// Synchronous / SSR Multi-Line A4 Height Estimators & Splittable Pagination Fallback.
import {
  A4_CONTENT_WIDTH_PX,
  computeTableColumnPercents,
  splitExplicitMarkdownChunks,
  visualTextLength,
} from './a4-markdown-blocks.js'
import { extractSectionCode } from './dom-utils.js'
import { parseMarkdownBlocks } from './readme-briefing.js'

const SYNC_PAGE_BUDGET_PX = 864
const HTML_BR_SPLIT_RE = /<br\s*\/?>/gi

function estimateWrappedLines(text, availPx, fontPx) {
  const safeAvail = Math.max(fontPx * 2, Number(availPx) || A4_CONTENT_WIDTH_PX)
  let total = 0
  for (const part of String(text || '').replace(HTML_BR_SPLIT_RE, '\n').split('\n')) {
    total += Math.max(1, Math.ceil((visualTextLength(part) * (fontPx / 1.8) * 1.04) / safeAvail))
  }
  return Math.max(1, total)
}

function estimateHeadingHeightPx(block) {
  const text = String(block?.text || '')
  if (block?.level === 1) return estimateWrappedLines(text, A4_CONTENT_WIDTH_PX, 23) * 32 + 22
  if (block?.level === 2) return estimateWrappedLines(text, A4_CONTENT_WIDTH_PX, 17.5) * 25 + 36
  return estimateWrappedLines(text, A4_CONTENT_WIDTH_PX, 15.5) * 23 + 24
}

function estimateListItemHeightPx(itemText, depth = 0) {
  const avail = Math.max(180, A4_CONTENT_WIDTH_PX - 26 - Math.max(0, depth) * 20)
  return estimateWrappedLines(itemText, avail, 14.5) * 26 + 6
}

function estimateTableRowHeightPx(cells, colPercents, isHeader = false) {
  const count = Math.max(1, colPercents.length || (Array.isArray(cells) ? cells.length : 1))
  let maxLines = 1
  for (let c = 0; c < count; c += 1) {
    const colPx = Math.max(32, ((colPercents[c] || 100 / count) / 100) * A4_CONTENT_WIDTH_PX - 16)
    const lines = estimateWrappedLines(Array.isArray(cells) ? (cells[c] ?? '') : '', colPx, 12.5)
    if (lines > maxLines) maxLines = lines
  }
  return maxLines * 20 + (isHeader ? 18 : 15)
}

export function estimateCodeLineHeightPx(lineText) {
  return estimateWrappedLines(lineText || ' ', A4_CONTENT_WIDTH_PX - 30, 12.5) * 20
}

function estimateMinStartHeightPx(block) {
  if (!block) return 0
  switch (block.type) {
    case 'heading': return estimateHeadingHeightPx(block)
    case 'paragraph': return Math.min(estimateWrappedLines(block.text, A4_CONTENT_WIDTH_PX, 14.5) * 26 + 14, 66)
    case 'blockquote': return Math.min(estimateWrappedLines(block.text, A4_CONTENT_WIDTH_PX - 36, 14) * 24 + 34, 82)
    case 'list': return (block.items?.length ? estimateListItemHeightPx(block.items[0], block.depths?.[0] || 0) : 26) + 16
    case 'table': {
      const cp = computeTableColumnPercents(block.headers, block.rows)
      return estimateTableRowHeightPx(block.headers, cp, true) + 28 + (block.rows?.length ? estimateTableRowHeightPx(block.rows[0], cp, false) : 0)
    }
    case 'code': return (block.lines || []).slice(0, 3).reduce((s, ln) => s + estimateCodeLineHeightPx(ln), 40)
    case 'hr': return 32
    default: return 36
  }
}

export function estimateBlockHeightPx(block) {
  if (!block) return 32
  switch (block.type) {
    case 'heading': return estimateHeadingHeightPx(block)
    case 'paragraph': return estimateWrappedLines(block.text, A4_CONTENT_WIDTH_PX, 14.5) * 26 + 14
    case 'blockquote': return estimateWrappedLines(block.text, A4_CONTENT_WIDTH_PX - 36, 14) * 24 + 34
    case 'list': return (block.items || []).reduce((s, it, i) => s + estimateListItemHeightPx(it, block.depths?.[i] || 0), 14)
    case 'table': {
      const cp = computeTableColumnPercents(block.headers, block.rows)
      return (block.rows || []).reduce(
        (s, r) => s + estimateTableRowHeightPx(r, cp, false),
        estimateTableRowHeightPx(block.headers, cp, true) + 28 + (block.isContinuation ? 22 : 0),
      )
    }
    case 'code': return (block.lines || ['']).reduce((s, ln) => s + estimateCodeLineHeightPx(ln), 40)
    case 'hr': return 32
    default: return 44
  }
}

export function paginateMarkdownToA4Pages(markdown, { docTitle = '', filename = '', budgetPx = SYNC_PAGE_BUDGET_PX } = {}) {
  const budget = Math.max(400, Number(budgetPx) || SYNC_PAGE_BUDGET_PX)
  const pages = []
  let activeChapter = ''

  for (const chunk of splitExplicitMarkdownChunks(markdown)) {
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

    const recordHeadingMeta = (block) => {
      if (block.level === 1) activeChapter = block.text
      const code = extractSectionCode(block.text)
      if (code && (!pageSectionCode || (!pageSectionCode.startsWith('§') && code.startsWith('§')))) pageSectionCode = code
      if (!pageSectionTitle) pageSectionTitle = block.text
    }

    for (let bi = 0; bi < blocks.length; bi += 1) {
      const block = blocks[bi]

      if (block.type === 'heading') {
        const headingH = estimateHeadingHeightPx(block)
        let keepWithH = headingH
        for (let k = bi + 1; k < Math.min(blocks.length, bi + 4); k += 1) {
          keepWithH += estimateMinStartHeightPx(blocks[k])
          if (blocks[k].type !== 'heading') break
        }
        if (currentBlocks.length > 0 && usedPx + keepWithH > budget) flushPage()
        recordHeadingMeta(block)
        currentBlocks.push(block)
        usedPx += headingH
        continue
      }

      if (block.type === 'table') {
        const colPercents = computeTableColumnPercents(block.headers, block.rows)
        const rows = Array.isArray(block.rows) ? block.rows : []
        const headBaseH = estimateTableRowHeightPx(block.headers, colPercents, true) + 28
        const rowHeights = rows.map((r) => estimateTableRowHeightPx(r, colPercents, false))
        if (rows.length === 0) {
          if (currentBlocks.length > 0 && usedPx + headBaseH > budget) flushPage()
          currentBlocks.push({ ...block, colPercents, isContinuation: false })
          usedPx += headBaseH
          continue
        }
        const firstTwoH = rowHeights.slice(0, Math.min(2, rowHeights.length)).reduce((a, b) => a + b, 0)
        if (currentBlocks.length > 0 && usedPx + headBaseH + firstTwoH > budget) flushPage()

        let rowCursor = 0
        while (rowCursor < rows.length) {
          const isContinuation = rowCursor > 0
          const avail = Math.max(0, budget - usedPx)
          let chunkH = headBaseH + (isContinuation ? 22 : 0)
          const chunkRows = []
          while (rowCursor < rows.length) {
            const rh = rowHeights[rowCursor]
            if (chunkRows.length > 0 && chunkH + rh > avail) break
            chunkRows.push(rows[rowCursor])
            chunkH += rh
            rowCursor += 1
            if (chunkH >= avail) break
          }
          currentBlocks.push({ type: 'table', headers: block.headers, aligns: block.aligns || [], colPercents, rows: chunkRows, isContinuation })
          usedPx += chunkH
          if (rowCursor < rows.length) flushPage()
        }
        continue
      }

      if (block.type === 'list') {
        const items = Array.isArray(block.items) ? block.items : []
        const depths = Array.isArray(block.depths) ? block.depths : []
        const baseStart = block.ordered ? Math.max(1, Number(block.start) || 1) : 1
        if (items.length === 0) continue
        const itemHeights = items.map((it, idx) => estimateListItemHeightPx(it, depths[idx] || 0))
        if (currentBlocks.length > 0 && usedPx + 14 + itemHeights[0] > budget) flushPage()

        let cursor = 0
        while (cursor < items.length) {
          const avail = Math.max(0, budget - usedPx)
          let chunkH = 14
          const chunkStart = cursor
          const chunkItems = []
          const chunkDepths = []
          while (cursor < items.length) {
            const ih = itemHeights[cursor]
            if (chunkItems.length > 0 && chunkH + ih > avail) break
            chunkItems.push(items[cursor])
            chunkDepths.push(depths[cursor] || 0)
            chunkH += ih
            cursor += 1
            if (chunkH >= avail) break
          }
          currentBlocks.push({
            type: 'list',
            ordered: Boolean(block.ordered),
            ...(block.ordered ? { start: baseStart + chunkStart } : {}),
            items: chunkItems,
            depths: chunkDepths,
          })
          usedPx += chunkH
          if (cursor < items.length) flushPage()
        }
        continue
      }

      if (block.type === 'code') {
        const lines = Array.isArray(block.lines) && block.lines.length > 0 ? block.lines : ['']
        const lineHeights = lines.map((ln) => estimateCodeLineHeightPx(ln))
        const firstThreeH = lineHeights.slice(0, Math.min(3, lineHeights.length)).reduce((a, b) => a + b, 40)
        if (currentBlocks.length > 0 && usedPx + firstThreeH > budget) flushPage()

        let cursor = 0
        while (cursor < lines.length) {
          const isContinuation = cursor > 0
          const avail = Math.max(0, budget - usedPx)
          let chunkH = 40
          const chunkLines = []
          while (cursor < lines.length) {
            const lh = lineHeights[cursor]
            if (chunkLines.length > 0 && chunkH + lh > avail) break
            chunkLines.push(lines[cursor])
            chunkH += lh
            cursor += 1
            if (chunkH >= avail) break
          }
          currentBlocks.push({ type: 'code', lang: block.lang || 'text', lines: chunkLines, isContinuation })
          usedPx += chunkH
          if (cursor < lines.length) flushPage()
        }
        continue
      }

      const h = estimateBlockHeightPx(block)
      if (currentBlocks.length > 0 && usedPx + h > budget) flushPage()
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
