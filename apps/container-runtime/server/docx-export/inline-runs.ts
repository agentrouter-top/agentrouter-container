// Inline Markdown & safe inline HTML compiler producing OOXML TextRun arrays.
// Converts <br>/<br/> to real OOXML breaks, renders <sup>/<sub>/<u>/<b>/<i>/<s>/<code>,
// strips stray HTML comments & wrapper tags cleanly without leaking raw HTML markup.

import { Lexer, type Token, type Tokens } from 'marked'
import { ShadingType, TextRun, UnderlineType, type IRunOptions } from 'docx'
import { COLORS, FONT_BODY, FONT_CODE, stripHtmlComments } from './styles.ts'

type InlineHtmlTag = 'sup' | 'sub' | 'u' | 'strong' | 'em' | 'del' | 'code'

const INLINE_TAG_MAP: Record<string, InlineHtmlTag> = {
  sup: 'sup',
  sub: 'sub',
  u: 'u',
  ins: 'u',
  b: 'strong',
  strong: 'strong',
  i: 'em',
  em: 'em',
  s: 'del',
  del: 'del',
  strike: 'del',
  code: 'code',
}

const HTML_TAG_SCAN_RE = /<\/?[a-zA-Z][a-zA-Z0-9-]*(?:\s+[^<>]*)?\/?>/g

function decodeSafeHtmlEntities(str: string): string {
  if (!str.includes('&')) return str
  return str
    .replace(/&nbsp;/gi, ' ')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&amp;/gi, '&')
}

function stripHiddenHtmlBlocks(raw: string): string {
  return stripHtmlComments(raw).replace(/<(script|style)\b[^>]*>[\s\S]*?<\/\1>/gi, '')
}

function stripHiddenHtmlOutsideCodeSpans(text: string): string {
  if (!text.includes('<')) return text
  let out = ''
  let i = 0
  let plainStart = 0
  const flushPlain = (end: number) => {
    if (end > plainStart) out += stripHiddenHtmlBlocks(text.slice(plainStart, end))
  }
  while (i < text.length) {
    if (text[i] === '`') {
      let ticks = 0
      while (i + ticks < text.length && text[i + ticks] === '`') ticks += 1
      const fence = '`'.repeat(ticks)
      const closeIdx = text.indexOf(fence, i + ticks)
      if (closeIdx !== -1) {
        flushPlain(i)
        out += text.slice(i, closeIdx + ticks)
        i = closeIdx + ticks
        plainStart = i
        continue
      }
      i += ticks
      continue
    }
    i += 1
  }
  flushPlain(text.length)
  return out
}

function deriveHtmlStackStyle(
  htmlStack: readonly InlineHtmlTag[],
  baseStyle: Partial<IRunOptions>,
): Partial<IRunOptions> {
  if (htmlStack.length === 0) return {}
  let script: 'sup' | 'sub' | null = null
  let underline = false
  let bold = false
  let italics = false
  let strike = false
  let code = false

  for (const tag of htmlStack) {
    if (tag === 'sup') script = 'sup'
    else if (tag === 'sub') script = 'sub'
    else if (tag === 'u') underline = true
    else if (tag === 'strong') bold = true
    else if (tag === 'em') italics = true
    else if (tag === 'del') strike = true
    else if (tag === 'code') code = true
  }

  const color =
    baseStyle.color ??
    (code ? COLORS.indigo : bold ? COLORS.ink : strike ? COLORS.muted : undefined)
  return {
    ...(code
      ? {
          font: FONT_CODE,
          size: baseStyle.size ?? 19,
          shading: { type: ShadingType.CLEAR, fill: COLORS.codeBg },
        }
      : {}),
    ...(color ? { color } : {}),
    ...(bold ? { bold: true } : {}),
    ...(italics ? { italics: true } : {}),
    ...(strike ? { strike: true } : {}),
    ...(underline ? { underline: baseStyle.underline ?? { type: UnderlineType.SINGLE } } : {}),
    ...(script === 'sup' ? { superScript: true } : {}),
    ...(script === 'sub' ? { subScript: true } : {}),
  }
}

function pushPlainRun(
  runs: TextRun[],
  rawText: string,
  baseStyle: Partial<IRunOptions>,
  htmlStack: readonly InlineHtmlTag[],
  styleOverride: Partial<IRunOptions> = {},
): void {
  const decoded = decodeSafeHtmlEntities(rawText)
  if (!decoded) return
  const htmlStyle = deriveHtmlStackStyle(htmlStack, baseStyle)
  runs.push(
    new TextRun({
      text: decoded,
      font: FONT_BODY,
      size: 21, // 10.5pt
      color: COLORS.plum,
      ...baseStyle,
      ...htmlStyle,
      ...styleOverride,
    }),
  )
}

function extractImageAlt(tagRaw: string): string {
  const doubleQuoted = tagRaw.match(/\balt\s*=\s*"([^"]*)"/i)
  if (doubleQuoted?.[1]?.trim()) return doubleQuoted[1].trim()
  const singleQuoted = tagRaw.match(/\balt\s*=\s*'([^']*)'/i)
  if (singleQuoted?.[1]?.trim()) return singleQuoted[1].trim()
  return '图片'
}

function applyHtmlTag(
  tagRaw: string,
  runs: TextRun[],
  baseStyle: Partial<IRunOptions>,
  htmlStack: InlineHtmlTag[],
): void {
  const m = tagRaw.match(/^<(\/)?\s*([a-zA-Z][a-zA-Z0-9-]*)\b([^>]*)?>$/)
  if (!m) return
  const isClosing = Boolean(m[1])
  const tagName = m[2]!.toLowerCase()
  const attrs = m[3] ?? ''
  const isSelfClosing = /\/\s*$/.test(attrs)

  if (tagName === 'br') {
    runs.push(new TextRun({ break: 1 }))
    return
  }

  if (tagName === 'img') {
    pushPlainRun(runs, `[${extractImageAlt(tagRaw)}]`, baseStyle, htmlStack)
    return
  }

  const canonical = INLINE_TAG_MAP[tagName]
  if (canonical) {
    if (isClosing) {
      const idx = htmlStack.lastIndexOf(canonical)
      if (idx >= 0) htmlStack.splice(idx, 1)
    } else if (!isSelfClosing) {
      htmlStack.push(canonical)
    }
    return
  }

  if (isClosing && (tagName === 'p' || tagName === 'div' || tagName === 'li' || tagName === 'tr')) {
    if (runs.length > 0) runs.push(new TextRun({ break: 1 }))
  }
}

function processRawHtmlChunk(
  raw: string,
  runs: TextRun[],
  baseStyle: Partial<IRunOptions>,
  htmlStack: InlineHtmlTag[],
): void {
  const cleaned = stripHiddenHtmlBlocks(raw)
  if (!cleaned) return

  HTML_TAG_SCAN_RE.lastIndex = 0
  let cursor = 0
  let match: RegExpExecArray | null
  while ((match = HTML_TAG_SCAN_RE.exec(cleaned)) !== null) {
    if (match.index > cursor) {
      pushPlainRun(runs, cleaned.slice(cursor, match.index), baseStyle, htmlStack)
    }
    applyHtmlTag(match[0], runs, baseStyle, htmlStack)
    cursor = match.index + match[0].length
  }
  if (cursor < cleaned.length) {
    pushPlainRun(runs, cleaned.slice(cursor), baseStyle, htmlStack)
  }
}

function pushInlineTokensToRuns(
  tokens: Token[],
  runs: TextRun[],
  baseStyle: Partial<IRunOptions>,
  htmlStack: InlineHtmlTag[],
): void {
  for (const token of tokens) {
    switch (token.type) {
      case 'codespan': {
        const t = token as Tokens.Codespan
        const htmlStyle = deriveHtmlStackStyle(htmlStack, baseStyle)
        runs.push(
          new TextRun({
            text: t.text,
            font: FONT_CODE,
            size: 19,
            color: COLORS.indigo,
            shading: { type: ShadingType.CLEAR, fill: COLORS.codeBg },
            ...baseStyle,
            ...htmlStyle,
          }),
        )
        break
      }
      case 'link': {
        const t = token as Tokens.Link
        const linkStyle: Partial<IRunOptions> = {
          color: COLORS.indigo,
          underline: { type: UnderlineType.SINGLE, color: COLORS.indigo },
          ...baseStyle,
        }
        if (Array.isArray(t.tokens) && t.tokens.length > 0) {
          pushInlineTokensToRuns(t.tokens, runs, linkStyle, htmlStack)
        } else {
          pushPlainRun(runs, t.text || t.href, linkStyle, htmlStack)
        }
        break
      }
      case 'strong': {
        const t = token as Tokens.Strong
        const boldStyle: Partial<IRunOptions> = { color: COLORS.ink, ...baseStyle, bold: true }
        if (Array.isArray(t.tokens) && t.tokens.length > 0) {
          pushInlineTokensToRuns(t.tokens, runs, boldStyle, htmlStack)
        } else {
          pushPlainRun(runs, t.text, boldStyle, htmlStack)
        }
        break
      }
      case 'em': {
        const t = token as Tokens.Em
        const emStyle: Partial<IRunOptions> = { ...baseStyle, italics: true }
        if (Array.isArray(t.tokens) && t.tokens.length > 0) {
          pushInlineTokensToRuns(t.tokens, runs, emStyle, htmlStack)
        } else {
          pushPlainRun(runs, t.text, emStyle, htmlStack)
        }
        break
      }
      case 'del': {
        const t = token as Tokens.Del
        const delStyle: Partial<IRunOptions> = { color: COLORS.muted, ...baseStyle, strike: true }
        if (Array.isArray(t.tokens) && t.tokens.length > 0) {
          pushInlineTokensToRuns(t.tokens, runs, delStyle, htmlStack)
        } else {
          pushPlainRun(runs, t.text, delStyle, htmlStack)
        }
        break
      }
      case 'br': {
        runs.push(new TextRun({ break: 1 }))
        break
      }
      case 'escape': {
        const t = token as Tokens.Escape
        pushPlainRun(runs, t.text, baseStyle, htmlStack)
        break
      }
      case 'image': {
        const t = token as Tokens.Image
        pushPlainRun(runs, `[${t.text || '图片'}]`, baseStyle, htmlStack)
        break
      }
      case 'checkbox': {
        const checked = Boolean((token as { checked?: boolean }).checked)
        pushPlainRun(runs, checked ? '☑ ' : '☐ ', baseStyle, htmlStack, {
          color: checked ? COLORS.indigo : COLORS.muted,
          bold: true,
        })
        break
      }
      case 'html': {
        const t = token as Tokens.HTML
        processRawHtmlChunk(t.raw || t.text || '', runs, baseStyle, htmlStack)
        break
      }
      case 'text': {
        const t = token as Tokens.Text
        if (Array.isArray(t.tokens) && t.tokens.length > 0) {
          pushInlineTokensToRuns(t.tokens, runs, baseStyle, htmlStack)
        } else {
          pushPlainRun(runs, t.text, baseStyle, htmlStack)
        }
        break
      }
      default: {
        const raw = 'raw' in token && typeof token.raw === 'string' ? token.raw : ''
        if (raw) pushPlainRun(runs, raw, baseStyle, htmlStack)
        break
      }
    }
  }
}

export function parseInlineRuns(
  text: string,
  baseStyle: Partial<IRunOptions> = {},
): TextRun[] {
  const runs: TextRun[] = []
  if (!text) return runs
  const sanitized = stripHiddenHtmlOutsideCodeSpans(text)
  if (!sanitized) return runs
  const inlineTokens = Lexer.lexInline(sanitized, { gfm: true, breaks: false })
  const htmlStack: InlineHtmlTag[] = []
  pushInlineTokensToRuns(inlineTokens, runs, baseStyle, htmlStack)
  return runs
}

export function stripHiddenHtmlOutsideCode(chunk: string): string {
  if (!chunk.includes('<')) return chunk
  const lines = chunk.split('\n')
  const parts: string[] = []
  let proseBuf: string[] = []
  let fenceBuf: string[] = []
  let inFence = false
  let fenceChar = ''
  let fenceLen = 0

  const flushProse = () => {
    if (proseBuf.length === 0) return
    parts.push(stripHiddenHtmlOutsideCodeSpans(proseBuf.join('\n')))
    proseBuf = []
  }

  for (const rawLine of lines) {
    const trimmed = rawLine.trim()
    if (!inFence) {
      const mOpen = trimmed.match(/^(`{3,}|~{3,})/)
      if (mOpen && !(mOpen[1]![0] === '`' && trimmed.slice(mOpen[1]!.length).includes('`'))) {
        flushProse()
        inFence = true
        fenceChar = mOpen[1]![0]!
        fenceLen = mOpen[1]!.length
        fenceBuf.push(rawLine)
        continue
      }
      proseBuf.push(rawLine)
    } else {
      fenceBuf.push(rawLine)
      if (trimmed.startsWith(fenceChar)) {
        let count = 0
        while (count < trimmed.length && trimmed[count] === fenceChar) count += 1
        if (count >= fenceLen && trimmed.slice(count).trim() === '') {
          parts.push(fenceBuf.join('\n'))
          fenceBuf = []
          inFence = false
          fenceChar = ''
          fenceLen = 0
        }
      }
    }
  }
  flushProse()
  if (fenceBuf.length > 0) parts.push(fenceBuf.join('\n'))
  return parts.join('\n')
}

export function splitBlockHtmlParagraphs(rawHtml: string): string[] {
  const cleaned = stripHiddenHtmlOutsideCodeSpans(rawHtml).trim()
  if (!cleaned) return []
  return cleaned
    .split(/<\/(?:p|div)>/i)
    .map((segment) => segment.replace(/^\s*<(?:p|div)\b[^>]*>/i, '').trim())
    .filter(Boolean)
}
