// Strictly Linear-Time O(N) HTML Tag & Element Scanner (`html-scanner.ts`).
// Zero multi-quantifier tag regexes, zero catastrophic backtracking on unclosed `<tag` or `</tag>`
// even on adversarial 5 MiB HTML payloads.

const MAX_TAG_HEADER_SCAN_BYTES = 4_096

export function isTagNameBoundary(ch: string | undefined): boolean {
  return (
    ch === undefined ||
    ch === '>' ||
    ch === '/' ||
    ch === ' ' ||
    ch === '\t' ||
    ch === '\n' ||
    ch === '\r' ||
    ch === '\f'
  )
}

function isAsciiLetter(code: number): boolean {
  return (code >= 65 && code <= 90) || (code >= 97 && code <= 122)
}

function isTagNameChar(code: number): boolean {
  return isAsciiLetter(code) || (code >= 48 && code <= 57)
}

function isWhitespaceChar(ch: string | undefined): boolean {
  return ch === ' ' || ch === '\t' || ch === '\n' || ch === '\r' || ch === '\f'
}

/** Extracts an HTML attribute value from a single bounded tag slice (`<= 4 KiB`) in linear time. */
export function readAttrFromTagSlice(tagSlice: string, attrNameLower: string): string | null {
  const lower = tagSlice.toLowerCase()
  const len = tagSlice.length
  let i = 0
  while (i < len && !isTagNameBoundary(tagSlice[i])) i += 1

  while (i < len) {
    while (i < len && (isWhitespaceChar(tagSlice[i]) || tagSlice[i] === '/')) i += 1
    if (i >= len || tagSlice[i] === '>') break

    const nameStart = i
    while (i < len && tagSlice[i] !== '=' && tagSlice[i] !== '>' && !isWhitespaceChar(tagSlice[i])) {
      i += 1
    }
    const name = lower.slice(nameStart, i)
    while (i < len && isWhitespaceChar(tagSlice[i])) i += 1

    let val = ''
    if (i < len && tagSlice[i] === '=') {
      i += 1
      while (i < len && isWhitespaceChar(tagSlice[i])) i += 1
      if (i < len && (tagSlice[i] === '"' || tagSlice[i] === "'")) {
        const quote = tagSlice[i]!
        i += 1
        const valStart = i
        const closeQuote = tagSlice.indexOf(quote, i)
        if (closeQuote === -1) {
          val = tagSlice.slice(valStart)
          i = len
        } else {
          val = tagSlice.slice(valStart, closeQuote)
          i = closeQuote + 1
        }
      } else {
        const valStart = i
        while (i < len && !isWhitespaceChar(tagSlice[i]) && tagSlice[i] !== '>') i += 1
        val = tagSlice.slice(valStart, i)
      }
    }

    if (name === attrNameLower) return val
  }
  return null
}

/** Linear O(N) tag stripper — never backtracks on unclosed `<`. */
export function stripTagsLinear(html: string): string {
  const parts: string[] = []
  let pos = 0
  while (pos < html.length) {
    const lt = html.indexOf('<', pos)
    if (lt === -1) {
      parts.push(html.slice(pos))
      break
    }
    if (lt > pos) parts.push(html.slice(pos, lt))
    const gt = html.indexOf('>', lt + 1)
    if (gt === -1) break
    parts.push(' ')
    pos = gt + 1
  }
  return parts.join('')
}

/** Linear O(N) HTML comment stripper (drops unclosed trailing comments in O(1)). */
export function stripHtmlCommentsLinear(html: string): string {
  if (!html.includes('<!--')) return html
  const out: string[] = []
  let pos = 0
  while (pos < html.length) {
    const start = html.indexOf('<!--', pos)
    if (start === -1) {
      out.push(html.slice(pos))
      break
    }
    if (start > pos) out.push(html.slice(pos, start))
    const end = html.indexOf('-->', start + 4)
    if (end === -1) break
    pos = end + 3
  }
  return out.join('')
}

function findCloseTagLinear(
  lower: string,
  tagName: string,
  fromIdx: number,
): { start: number; end: number } | null {
  const needle = `</${tagName}`
  let pos = fromIdx
  while (pos < lower.length) {
    const idx = lower.indexOf(needle, pos)
    if (idx === -1) return null
    const after = idx + needle.length
    if (!isTagNameBoundary(lower[after])) {
      pos = after
      continue
    }
    const gt = lower.indexOf('>', after)
    if (gt === -1) return null
    return { start: idx, end: gt + 1 }
  }
  return null
}

/**
 * Single-pass O(N) paired-element rewriter with missing-close-tag memoization.
 * Even on 5 MiB of unclosed `<script>`, `<a href="x">`, `<table>`, `<li>`, etc.,
 * each missing closing tag is searched AT MOST ONCE across the entire document.
 */
export function rewritePairedTagsLinear(
  html: string,
  targetTags: ReadonlySet<string>,
  replacer: (tagName: string, openTagSlice: string, innerHtml: string) => string,
): string {
  const lower = html.toLowerCase()
  const out: string[] = []
  const missingCloseTags = new Set<string>()
  let pos = 0

  while (pos < html.length) {
    const lt = html.indexOf('<', pos)
    if (lt === -1) {
      out.push(html.slice(pos))
      break
    }
    if (lt > pos) out.push(html.slice(pos, lt))

    if (!isAsciiLetter(lower.charCodeAt(lt + 1))) {
      out.push('<')
      pos = lt + 1
      continue
    }

    let nameEnd = lt + 2
    while (nameEnd < lower.length && isTagNameChar(lower.charCodeAt(nameEnd))) nameEnd += 1
    const tagName = lower.slice(lt + 1, nameEnd)
    if (!targetTags.has(tagName) || !isTagNameBoundary(lower[nameEnd])) {
      out.push(html.slice(lt, nameEnd))
      pos = nameEnd
      continue
    }

    const gt = html.indexOf('>', nameEnd)
    if (gt === -1) {
      out.push(html.slice(lt))
      break
    }

    const openTagSlice = html.slice(lt, gt + 1)
    if (openTagSlice.endsWith('/>')) {
      out.push(replacer(tagName, openTagSlice, ''))
      pos = gt + 1
      continue
    }

    if (missingCloseTags.has(tagName)) {
      out.push(openTagSlice)
      pos = gt + 1
      continue
    }

    const close = findCloseTagLinear(lower, tagName, gt + 1)
    if (!close) {
      missingCloseTags.add(tagName)
      out.push(openTagSlice)
      pos = gt + 1
      continue
    }

    out.push(replacer(tagName, openTagSlice, html.slice(gt + 1, close.start)))
    pos = close.end
  }

  return out.join('')
}

function sliceBalancedInnerHtmlLinear(
  html: string,
  lower: string,
  tagName: string,
  contentStart: number,
): string {
  let depth = 1
  let pos = contentStart
  while (pos < lower.length) {
    const lt = lower.indexOf('<', pos)
    if (lt === -1) break
    const isClose = lower[lt + 1] === '/'
    const nameStart = isClose ? lt + 2 : lt + 1
    if (
      lower.startsWith(tagName, nameStart) &&
      isTagNameBoundary(lower[nameStart + tagName.length])
    ) {
      const gt = lower.indexOf('>', nameStart + tagName.length)
      if (gt === -1) break
      const selfClosing = !isClose && lower[gt - 1] === '/'
      if (!selfClosing) {
        depth += isClose ? -1 : 1
        if (depth === 0) return html.slice(contentStart, lt)
      }
      pos = gt + 1
      continue
    }
    pos = lt + 1
  }
  return html.slice(contentStart)
}

export function extractElementInnerHtmlById(html: string, idLower: string): string | null {
  const lower = html.toLowerCase()
  let pos = 0
  while (pos < lower.length) {
    const lt = lower.indexOf('<', pos)
    if (lt === -1) return null
    if (!isAsciiLetter(lower.charCodeAt(lt + 1))) {
      pos = lt + 1
      continue
    }
    const gt = html.indexOf('>', lt + 1)
    if (gt === -1) return null
    if (gt - lt <= MAX_TAG_HEADER_SCAN_BYTES) {
      const tagSlice = html.slice(lt, gt + 1)
      const attrId = readAttrFromTagSlice(tagSlice, 'id')
      if (attrId && attrId.trim().toLowerCase() === idLower) {
        let nameEnd = lt + 2
        while (nameEnd < gt && isTagNameChar(lower.charCodeAt(nameEnd))) nameEnd += 1
        const tagName = lower.slice(lt + 1, nameEnd)
        return sliceBalancedInnerHtmlLinear(html, lower, tagName, gt + 1)
      }
    }
    pos = gt + 1
  }
  return null
}

export function extractElementInnerHtmlByTag(html: string, tagName: string): string | null {
  const lower = html.toLowerCase()
  const needle = `<${tagName}`
  let pos = 0
  while (pos < lower.length) {
    const lt = lower.indexOf(needle, pos)
    if (lt === -1) return null
    if (!isTagNameBoundary(lower[lt + needle.length])) {
      pos = lt + needle.length
      continue
    }
    const gt = lower.indexOf('>', lt + needle.length)
    if (gt === -1) return null
    return sliceBalancedInnerHtmlLinear(html, lower, tagName, gt + 1)
  }
  return null
}

export function extractMetaContent(
  html: string,
  nameOrPropLower: string,
  decodeEntities: (raw: string) => string,
): string | null {
  const lower = html.toLowerCase()
  let pos = 0
  while (pos < lower.length) {
    const lt = lower.indexOf('<meta', pos)
    if (lt === -1) return null
    if (!isTagNameBoundary(lower[lt + 5])) {
      pos = lt + 5
      continue
    }
    const gt = html.indexOf('>', lt + 5)
    if (gt === -1) return null
    if (gt - lt <= MAX_TAG_HEADER_SCAN_BYTES) {
      const slice = html.slice(lt, gt + 1)
      const prop = readAttrFromTagSlice(slice, 'property')?.trim().toLowerCase()
      const name = readAttrFromTagSlice(slice, 'name')?.trim().toLowerCase()
      if (prop === nameOrPropLower || name === nameOrPropLower) {
        const content = readAttrFromTagSlice(slice, 'content')
        if (content) return decodeEntities(content).trim()
      }
    }
    pos = gt + 1
  }
  return null
}
