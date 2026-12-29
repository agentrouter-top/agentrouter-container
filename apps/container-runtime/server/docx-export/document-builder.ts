// Top-level Markdown-to-DOCX document orchestrator: pagebreak splitting, block dispatch,
// running A4 headers/footers, and Packer serialization.

import { marked, type Tokens } from 'marked'
import {
  AlignmentType,
  Document,
  Footer,
  Header,
  Packer,
  PageNumber,
  Paragraph,
  Table,
  TextRun,
} from 'docx'
import {
  A4_HEIGHT_TWIPS,
  A4_WIDTH_TWIPS,
  COLORS,
  FONT_BODY,
  PAGE_MARGIN_TWIPS,
  isPageBreakMarker,
  isTocHeading,
  stripInlineMarkdown,
  type MarkdownDocxOptions,
} from './styles.ts'
import { parseInlineRuns, splitBlockHtmlParagraphs, stripHiddenHtmlOutsideCode } from './inline-runs.ts'
import { buildDocxTable, mapMarkedAlign } from './tables.ts'
import {
  buildEditorialHeaderBlock,
  buildFormalCoverBlock,
  extractMarkdownTitle,
  parseCoverContent,
} from './cover.ts'
import {
  buildCodeBlockParagraph,
  buildHeadingParagraph,
  buildHorizontalRuleParagraph,
  buildListParagraphs,
  buildTocEntryParagraph,
} from './blocks.ts'
import { buildBlockquoteOrCalloutElements } from './callouts.ts'

function splitMarkdownByPageBreaks(bodySource: string): string[] {
  const bodyChunks: string[] = []
  const rawLines = bodySource.split('\n')
  let curChunk: string[] = []
  let inFence = false
  let fenceChar = ''
  let fenceLen = 0

  for (const rawLine of rawLines) {
    const trimmed = rawLine.trim()
    if (!inFence) {
      const mOpen = trimmed.match(/^(`{3,}|~{3,})/)
      if (mOpen && !(mOpen[1]![0] === '`' && trimmed.slice(mOpen[1]!.length).includes('`'))) {
        inFence = true
        fenceChar = mOpen[1]![0]!
        fenceLen = mOpen[1]!.length
        curChunk.push(rawLine)
        continue
      }
      if (isPageBreakMarker(trimmed)) {
        bodyChunks.push(curChunk.join('\n'))
        curChunk = []
        continue
      }
    } else if (trimmed.startsWith(fenceChar)) {
      let count = 0
      while (count < trimmed.length && trimmed[count] === fenceChar) count += 1
      if (count >= fenceLen && trimmed.slice(count).trim() === '') {
        inFence = false
        fenceChar = ''
        fenceLen = 0
      }
    }
    curChunk.push(rawLine)
  }
  bodyChunks.push(curChunk.join('\n'))
  return bodyChunks
}

export async function markdownToDocxBuffer(options: MarkdownDocxOptions): Promise<Buffer> {
  const normalized = options.markdown.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n')
  const title = (options.title?.trim() || extractMarkdownTitle(normalized, '交付文档')).trim()
  const generatedAt = options.generatedAt ?? new Date()

  let bodySource = normalized
  const coverMatch = normalized.match(/<!--\s*cover:start\s*-->([\s\S]*?)<!--\s*cover:end\s*-->/i)
  const children: Array<Paragraph | Table> = []
  let pendingPageBreak = false
  let skippedMatchingTopH1 = false

  if (coverMatch?.[1]) {
    const coverMeta = parseCoverContent(coverMatch[1])
    children.push(
      ...buildFormalCoverBlock({
        cover: coverMeta,
        fallbackTitle: title,
        version: options.version,
        generatedAt,
      }),
    )
    bodySource = `${normalized.slice(0, coverMatch.index ?? 0)}\n${normalized.slice((coverMatch.index ?? 0) + coverMatch[0].length)}`
    pendingPageBreak = true
    skippedMatchingTopH1 = true
  } else {
    children.push(
      ...buildEditorialHeaderBlock({
        title,
        version: options.version,
        generatedAt,
        subtitle: options.subtitle ?? '序章智能交付空间',
      }),
    )
  }

  const consumePageBreak = (): boolean => {
    const pb = pendingPageBreak
    pendingPageBreak = false
    return pb
  }

  const bodyChunks = splitMarkdownByPageBreaks(bodySource)
  let inTocSection = false

  for (let chunkIdx = 0; chunkIdx < bodyChunks.length; chunkIdx += 1) {
    if (chunkIdx > 0) {
      pendingPageBreak = true
      inTocSection = false
    }
    const chunkText = bodyChunks[chunkIdx] ?? ''
    if (!chunkText.trim()) continue

    const sanitizedChunk = stripHiddenHtmlOutsideCode(chunkText)
    if (!sanitizedChunk.trim()) continue
    const tokens = marked.lexer(sanitizedChunk, { gfm: true, breaks: false })

    for (const token of tokens) {
      if (!token || token.type === 'space' || token.type === 'def') continue

      if (token.type === 'html') {
        const segments = splitBlockHtmlParagraphs(String((token as Tokens.HTML).raw || ''))
        for (const seg of segments) {
          const runs = parseInlineRuns(seg)
          if (runs.length === 0) continue
          const pb = consumePageBreak()
          children.push(
            new Paragraph({
              ...(pb ? { pageBreakBefore: true } : {}),
              spacing: { before: 60, after: 140, line: 360 },
              children: runs,
            }),
          )
        }
        continue
      }

      if (token.type === 'code') {
        const codeText = String((token as Tokens.Code).text ?? '')
        if (codeText) children.push(buildCodeBlockParagraph(codeText, consumePageBreak()))
        continue
      }

      if (token.type === 'hr') {
        children.push(buildHorizontalRuleParagraph(consumePageBreak()))
        continue
      }

      if (token.type === 'heading') {
        const hTok = token as Tokens.Heading
        const level = Math.min(4, Math.max(1, hTok.depth || 1)) as 1 | 2 | 3 | 4
        const headingText = String(hTok.text || '').trim()
        const cleanHeading = stripInlineMarkdown(headingText).trim()
        if (level === 1 && !skippedMatchingTopH1 && cleanHeading === title) {
          skippedMatchingTopH1 = true
          continue
        }
        skippedMatchingTopH1 = true

        if (level <= 2 && isTocHeading(cleanHeading)) {
          inTocSection = true
        } else if (level === 1 || (level === 2 && !/附表|附件/.test(cleanHeading))) {
          inTocSection = false
        }

        children.push(buildHeadingParagraph(level, headingText, consumePageBreak()))
        continue
      }

      if (token.type === 'table') {
        const tTok = token as Tokens.Table
        if (consumePageBreak()) {
          children.push(new Paragraph({ pageBreakBefore: true, spacing: { before: 0, after: 0 }, children: [] }))
        }
        const headerCells = tTok.header.map((c) => String(c?.text ?? '').trim())
        const alignments = tTok.align.map((a) => mapMarkedAlign(a))
        const bodyRows = tTok.rows.map((row) => row.map((c) => String(c?.text ?? '').trim()))
        children.push(buildDocxTable(headerCells, bodyRows, alignments))
        children.push(new Paragraph({ spacing: { before: 0, after: 120 }, children: [] }))
        continue
      }

      if (token.type === 'blockquote') {
        children.push(...buildBlockquoteOrCalloutElements(token as Tokens.Blockquote, consumePageBreak))
        continue
      }

      if (token.type === 'list') {
        children.push(
          ...buildListParagraphs(token as Tokens.List, 0, { inTocSection, consumePageBreak }),
        )
        continue
      }

      if (token.type === 'paragraph' || token.type === 'text') {
        const rawText = String(('text' in token ? token.text : token.raw) || '')
        const pLines = rawText.split('\n').map((l) => l.trim()).filter(Boolean)
        if (pLines.length === 0) continue
        if (inTocSection) {
          for (const tl of pLines) children.push(buildTocEntryParagraph(tl, consumePageBreak()))
        } else {
          const runs = parseInlineRuns(pLines.join(' '))
          if (runs.length === 0) continue
          const pb = consumePageBreak()
          children.push(
            new Paragraph({
              ...(pb ? { pageBreakBefore: true } : {}),
              spacing: { before: 60, after: 140, line: 360 },
              children: runs,
            }),
          )
        }
      }
    }
  }

  if (pendingPageBreak) {
    children.push(new Paragraph({ pageBreakBefore: true, children: [] }))
  }

  const doc = new Document({
    creator: '序章 · 智能交付空间',
    title,
    description: `${title}${options.version ? ` (${options.version})` : ''}`,
    styles: {
      default: {
        document: {
          run: { font: FONT_BODY, size: 21, color: COLORS.plum },
          paragraph: { spacing: { line: 360 } },
        },
      },
    },
    sections: [
      {
        properties: {
          titlePage: true,
          page: {
            size: { width: A4_WIDTH_TWIPS, height: A4_HEIGHT_TWIPS },
            margin: {
              top: PAGE_MARGIN_TWIPS,
              bottom: PAGE_MARGIN_TWIPS,
              left: PAGE_MARGIN_TWIPS,
              right: PAGE_MARGIN_TWIPS,
              header: 720,
              footer: 720,
            },
          },
        },
        headers: {
          first: new Header({ children: [] }),
          default: new Header({
            children: [
              new Paragraph({
                alignment: AlignmentType.RIGHT,
                children: [
                  new TextRun({
                    text: options.version ? `${title} · ${options.version}` : title,
                    font: FONT_BODY,
                    size: 17,
                    color: COLORS.faint,
                  }),
                ],
              }),
            ],
          }),
        },
        footers: {
          first: new Footer({ children: [] }),
          default: new Footer({
            children: [
              new Paragraph({
                alignment: AlignmentType.CENTER,
                children: [
                  new TextRun({ text: '第 ', font: FONT_BODY, size: 18, color: COLORS.faint }),
                  new TextRun({ children: [PageNumber.CURRENT], font: FONT_BODY, size: 18, color: COLORS.muted }),
                  new TextRun({ text: ' 页 / 共 ', font: FONT_BODY, size: 18, color: COLORS.faint }),
                  new TextRun({ children: [PageNumber.TOTAL_PAGES], font: FONT_BODY, size: 18, color: COLORS.muted }),
                  new TextRun({ text: ' 页', font: FONT_BODY, size: 18, color: COLORS.faint }),
                ],
              }),
            ],
          }),
        },
        children,
      },
    ],
  })

  return Buffer.from(await Packer.toBuffer(doc))
}
