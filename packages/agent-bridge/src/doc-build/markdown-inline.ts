// Frontmatter extractor and deterministic inline Markdown run parser.
// Supports **bold**, *italic*, ***bold+italic***, ~~strike~~, `code`, [label](url),
// inline `<br>` / `<br/>` hard breaks, and backslash escapes without regex backtracking.
import type { FrontmatterMeta, InlineRun } from './types.ts'

const HTML_BR_RE = /^<br\s*\/?>/i

function unquoteYamlValue(raw: string): string {
  const trimmed = raw.trim()
  if (
    (trimmed.startsWith('"') && trimmed.endsWith('"')) ||
    (trimmed.startsWith("'") && trimmed.endsWith("'"))
  ) {
    return trimmed.slice(1, -1).trim()
  }
  return trimmed
}

export function extractFrontmatter(rawMarkdown: string): {
  frontmatter: FrontmatterMeta
  body: string
} {
  const normalized = rawMarkdown.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n')
  if (!normalized.startsWith('---\n')) {
    return { frontmatter: {}, body: normalized }
  }
  const lines = normalized.split('\n')
  let endLine = -1
  for (let i = 1; i < lines.length; i += 1) {
    if (lines[i]!.trim() === '---' || lines[i]!.trim() === '...') {
      endLine = i
      break
    }
  }
  if (endLine === -1) {
    return { frontmatter: {}, body: normalized }
  }

  const meta: FrontmatterMeta = {}
  for (let i = 1; i < endLine; i += 1) {
    const line = lines[i]!
    const colon = line.indexOf(':')
    if (colon <= 0) continue
    const key = line.slice(0, colon).trim().toLowerCase()
    const val = unquoteYamlValue(line.slice(colon + 1))
    if (!val) continue
    if (key === 'title') meta.title = val
    else if (key === 'subtitle') meta.subtitle = val
    else if (key === 'organization' || key === 'org' || key === 'company') meta.organization = val
    else if (key === 'author') meta.author = val
    else if (key === 'date') meta.date = val
    else if (key === 'version') meta.version = val
    else if (key === 'documentno' || key === 'document_no' || key === 'docno' || key === 'doc_no') {
      meta.documentNo = val
    } else if (key === 'header' || key === 'headertext' || key === 'header_text') {
      meta.headerText = val
    } else if (key === 'footer' || key === 'footertext' || key === 'footer_text') {
      meta.footerText = val
    }
  }
  return { frontmatter: meta, body: lines.slice(endLine + 1).join('\n') }
}

interface InlineStyleFlags {
  bold?: boolean
  italic?: boolean
  strike?: boolean
}

function pushTextRun(out: InlineRun[], text: string, flags: InlineStyleFlags, code?: boolean): void {
  if (!text) return
  const prev = out[out.length - 1]
  if (
    prev &&
    prev.kind === 'text' &&
    Boolean(prev.bold) === Boolean(flags.bold) &&
    Boolean(prev.italic) === Boolean(flags.italic) &&
    Boolean(prev.strike) === Boolean(flags.strike) &&
    Boolean(prev.code) === Boolean(code)
  ) {
    prev.text += text
    return
  }
  out.push({
    kind: 'text',
    text,
    ...(flags.bold ? { bold: true } : {}),
    ...(flags.italic ? { italic: true } : {}),
    ...(flags.strike ? { strike: true } : {}),
    ...(code ? { code: true } : {}),
  })
}

function trimTrailingSpacesBeforeBreak(out: InlineRun[]): void {
  const prev = out[out.length - 1]
  if (!prev || prev.kind !== 'text' || prev.code) return
  const trimmed = prev.text.replace(/[ \t]+$/, '')
  if (trimmed.length === 0) out.pop()
  else prev.text = trimmed
}

export function parseInlineRuns(text: string, flags: InlineStyleFlags = {}): InlineRun[] {
  const out: InlineRun[] = []
  let i = 0
  const len = text.length

  while (i < len) {
    if (text[i] === '\\' && i + 1 < len && /[\\`*_{}[\]()#+\-.!~|<>]/.test(text[i + 1]!)) {
      pushTextRun(out, text[i + 1]!, flags)
      i += 2
      continue
    }

    if (text[i] === '`') {
      const end = text.indexOf('`', i + 1)
      if (end > i + 1) {
        pushTextRun(out, text.slice(i + 1, end), flags, true)
        i = end + 1
        continue
      }
    }

    if (text[i] === '<') {
      const brMatch = HTML_BR_RE.exec(text.slice(i, i + 12))
      if (brMatch) {
        trimTrailingSpacesBeforeBreak(out)
        out.push({ kind: 'break' })
        i += brMatch[0].length
        while (i < len && (text[i] === ' ' || text[i] === '\t')) i += 1
        continue
      }
    }

    if (text[i] === '[') {
      const closeBracket = text.indexOf(']', i + 1)
      if (closeBracket > i + 1 && text[closeBracket + 1] === '(') {
        const closeParen = text.indexOf(')', closeBracket + 2)
        if (closeParen > closeBracket + 2) {
          const label = text.slice(i + 1, closeBracket)
          const url = text.slice(closeBracket + 2, closeParen).trim()
          if (url && !url.includes(' ')) {
            out.push({
              kind: 'link',
              text: label,
              url,
              ...(flags.bold ? { bold: true } : {}),
              ...(flags.italic ? { italic: true } : {}),
              ...(flags.strike ? { strike: true } : {}),
            })
            i = closeParen + 1
            continue
          }
        }
      }
    }

    if (text.startsWith('***', i)) {
      const end = text.indexOf('***', i + 3)
      if (end > i + 3) {
        out.push(...parseInlineRuns(text.slice(i + 3, end), { ...flags, bold: true, italic: true }))
        i = end + 3
        continue
      }
    }

    if (text.startsWith('**', i) || text.startsWith('__', i)) {
      const delim = text.slice(i, i + 2)
      const end = text.indexOf(delim, i + 2)
      if (end > i + 2) {
        out.push(...parseInlineRuns(text.slice(i + 2, end), { ...flags, bold: true }))
        i = end + 2
        continue
      }
    }

    if (text.startsWith('~~', i)) {
      const end = text.indexOf('~~', i + 2)
      if (end > i + 2) {
        out.push(...parseInlineRuns(text.slice(i + 2, end), { ...flags, strike: true }))
        i = end + 2
        continue
      }
    }

    if (text[i] === '*' && text[i + 1] !== '*' && text[i + 1] !== ' ') {
      const end = text.indexOf('*', i + 1)
      if (end > i + 1 && text[end - 1] !== ' ') {
        out.push(...parseInlineRuns(text.slice(i + 1, end), { ...flags, italic: true }))
        i = end + 1
        continue
      }
    }

    pushTextRun(out, text[i]!, flags)
    i += 1
  }

  return out
}

export function runsToPlainText(runs: readonly InlineRun[]): string {
  return runs.map((r) => (r.kind === 'break' ? '\n' : r.text)).join('')
}
