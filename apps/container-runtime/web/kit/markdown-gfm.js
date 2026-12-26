// Single Authoritative CommonMark + GFM Markdown AST & Safe DOM Inline Engine.
// Powered by official `marked.lexer(md, { gfm: true, breaks: false })` (MIT).
// Strictly ZERO `innerHTML` / HTML-string sinks — every DOM node is built via
// `createElement` + `createTextNode`, keeping raw HTML strictly inert text.

import { Lexer, marked } from './marked.esm.js'

const GFM_LEXER_OPTS = { gfm: true, breaks: false }

function isSafeHttpUrl(rawHref) {
  const s = String(rawHref || '').trim()
  if (!s) return false
  try {
    const parsed = new URL(s)
    return parsed.protocol === 'https:' || parsed.protocol === 'http:'
  } catch {
    return false
  }
}

function wrapSpacedLinkDestinations(line) {
  if (!line || !line.includes('](')) return line
  return line.replace(/(`+[^`]*`+)|(\[[^\]\n]+\]\()([^)\n<>]+)(\))/g, (full, codeSpan, prefix, dest, suffix) => {
    if (codeSpan) return codeSpan
    const trimmed = dest.trim()
    if (!trimmed.includes(' ') || /\s+["'][^"']*["']$/.test(trimmed)) return full
    return `${prefix}<${trimmed}>${suffix}`
  })
}

/**
 * Normalize Chinese circular bullet prefixes (`• `, `· `), Unicode line/paragraph separators
 * (`\u2028`/`\u2029`), and unescaped spaces in repo link destinations outside fenced code blocks
 * before handing off to `marked.lexer()`.
 */
export function normalizeMarkdownForGfm(markdown) {
  const lines = String(markdown || '').replace(/\r\n?/g, '\n').split('\n')
  let inFence = false
  let fenceChar = ''
  let fenceLen = 0

  for (let i = 0; i < lines.length; i += 1) {
    const raw = lines[i]
    const trimmed = raw.trim()
    if (!inFence) {
      const mOpen = trimmed.match(/^(`{3,}|~{3,})/)
      if (mOpen) {
        const ch = mOpen[1][0]
        const rest = trimmed.slice(mOpen[1].length)
        // CommonMark: backtick info strings cannot contain backticks (prevents matching inline ```code```)
        if (!(ch === '`' && rest.includes('`'))) {
          inFence = true
          fenceChar = ch
          fenceLen = mOpen[1].length
          continue
        }
      }
      let next = raw.replace(/[\u2028\u2029]/g, ' ')
      if (/^[ \t]*[•·]\s+/.test(next)) {
        next = next.replace(/^([ \t]*)[•·]\s+/, '$1- ')
      }
      lines[i] = wrapSpacedLinkDestinations(next)
    } else if (trimmed.startsWith(fenceChar)) {
      let count = 0
      while (count < trimmed.length && trimmed[count] === fenceChar) count += 1
      if (count >= fenceLen && trimmed.slice(count).trim() === '') {
        inFence = false
        fenceChar = ''
        fenceLen = 0
      }
    }
  }
  return lines.join('\n')
}

function extractBlockquoteLines(token) {
  const raw = String(token?.text || '')
  if (raw) {
    return raw.split('\n').map((ln) => ln.replace(/^>\s?/, '').trim()).filter(Boolean)
  }
  return []
}

function extractListItemParts(item) {
  const tokens = Array.isArray(item?.tokens) ? item.tokens : []
  const textParts = []
  const subLists = []

  for (const child of tokens) {
    if (!child) continue
    if (child.type === 'list') {
      subLists.push(child)
    } else if (child.type === 'space') {
      continue
    } else if (typeof child.text === 'string' && child.text.trim()) {
      textParts.push(child.text.replace(/\n+/g, ' ').trim())
    } else if (typeof child.raw === 'string' && child.raw.trim()) {
      textParts.push(child.raw.replace(/\n+/g, ' ').trim())
    }
  }

  let text = textParts.join(' ').trim()
  if (!text) {
    text = String(item?.text || '').split('\n')[0]?.trim() || ''
  }
  if (item?.task) {
    text = text.replace(/^\[[ xX]\]\s+/, '')
    text = `${item.checked ? '☑' : '☐'} ${text}`.trim()
  }
  return { text, subLists }
}

function emitListToken(listToken, depth, outBlocks) {
  const safeDepth = Math.min(4, Math.max(0, Number(depth) || 0))
  const ordered = Boolean(listToken?.ordered)
  const baseStart = ordered ? Math.max(1, Number(listToken?.start) || 1) : 1
  const listItems = Array.isArray(listToken?.items) ? listToken.items : []

  let bufItems = []
  let bufDepths = []
  let bufStart = baseStart

  const flushBuf = () => {
    if (bufItems.length === 0) return
    outBlocks.push({
      type: 'list',
      ordered,
      ...(ordered && bufStart > 1 ? { start: bufStart } : {}),
      items: bufItems,
      depths: bufDepths,
    })
    bufItems = []
    bufDepths = []
  }

  const appendUnorderedFlat = (subList, subDepth) => {
    const d = Math.min(4, subDepth)
    for (const subItem of subList.items || []) {
      const { text, subLists } = extractListItemParts(subItem)
      if (text) {
        bufItems.push(text)
        bufDepths.push(d)
      }
      for (const nested of subLists) {
        if (!nested.ordered) {
          appendUnorderedFlat(nested, d + 1)
        } else {
          flushBuf()
          emitListToken(nested, d + 1, outBlocks)
        }
      }
    }
  }

  listItems.forEach((item, idx) => {
    const { text, subLists } = extractListItemParts(item)
    if (text) {
      if (bufItems.length === 0) bufStart = baseStart + idx
      bufItems.push(text)
      bufDepths.push(safeDepth)
    }
    if (subLists.length > 0) {
      if (!ordered && subLists.every((s) => !s.ordered)) {
        for (const sub of subLists) appendUnorderedFlat(sub, safeDepth + 1)
      } else {
        flushBuf()
        for (const sub of subLists) emitListToken(sub, safeDepth + 1, outBlocks)
        bufStart = baseStart + idx + 1
      }
    }
  })

  flushBuf()
}

/**
 * Lex Markdown into canonical GFM block AST via `marked.lexer(md, { gfm: true, breaks: false })`.
 * Handles 100% CommonMark + GFM tables (including `:-:`, `:-`, `-:`, optional outer pipes,
 * escaped `\|`), nested lists, ordered list `start`, code fences with arbitrary info strings,
 * blockquotes, horizontal rules, and strips HTML comments while keeping non-comment HTML inert.
 */
export function lexGfmBlocks(markdown, { preserveLines = false } = {}) {
  const normalized = normalizeMarkdownForGfm(markdown)
  const tokens = marked.lexer(normalized, GFM_LEXER_OPTS)
  const blocks = []

  for (const token of tokens) {
    if (!token || token.type === 'space' || token.type === 'def') continue

    if (token.type === 'html') {
      const raw = String(token.raw || token.text || '').trim()
      if (!raw || raw.startsWith('<!--')) continue
      blocks.push(
        preserveLines
          ? { type: 'paragraph', text: raw, lines: raw.split('\n') }
          : { type: 'paragraph', text: raw },
      )
      continue
    }

    if (token.type === 'hr') {
      blocks.push({ type: 'hr' })
      continue
    }

    if (token.type === 'heading') {
      const level = Math.min(4, Math.max(1, Number(token.depth) || 1))
      const text = String(token.text || '').trim()
      if (!text) continue
      blocks.push(
        preserveLines
          ? { type: 'heading', level, depth: Number(token.depth) || level, text }
          : { type: 'heading', level, text },
      )
      continue
    }

    if (token.type === 'code') {
      const rawLang = String(token.lang || '').trim()
      const lang = rawLang ? rawLang.split(/\s+/)[0] : 'text'
      const codeBody = String(token.text ?? '')
      const lines = codeBody === '' ? [] : codeBody.split('\n')
      blocks.push(
        preserveLines
          ? { type: 'code', lang, rawLang, lines }
          : { type: 'code', lang, lines },
      )
      continue
    }

    if (token.type === 'table') {
      const headers = (token.header || []).map((cell) => String(cell?.text ?? '').trim())
      const aligns = (token.align || []).map((a) => a || 'left')
      const rows = (token.rows || []).map((row) =>
        (Array.isArray(row) ? row : []).map((cell) => String(cell?.text ?? '').trim()),
      )
      blocks.push({ type: 'table', headers, aligns, rows })
      continue
    }

    if (token.type === 'blockquote') {
      const qLines = extractBlockquoteLines(token)
      const text = qLines.join(' ').trim()
      blocks.push(
        preserveLines
          ? { type: 'blockquote', text, lines: qLines }
          : { type: 'blockquote', text },
      )
      continue
    }

    if (token.type === 'list') {
      emitListToken(token, 0, blocks)
      continue
    }

    if (token.type === 'paragraph' || token.type === 'text') {
      const rawText = String(token.text || token.raw || '')
      const lines = rawText.split('\n').map((l) => l.trim()).filter(Boolean)
      const text = lines.join(' ').trim()
      if (!text) continue
      blocks.push(
        preserveLines
          ? { type: 'paragraph', text, lines }
          : { type: 'paragraph', text },
      )
    }
  }

  return blocks
}

export function lexGfmInline(text) {
  const prepared = wrapSpacedLinkDestinations(String(text || '').replace(/[\u2028\u2029]/g, ' '))
  return Lexer.lexInline(prepared, GFM_LEXER_OPTS)
}

function renderInlineTokenList(doc, parent, tokens, opts) {
  for (const token of tokens) {
    if (!token) continue
    switch (token.type) {
      case 'strong': {
        const strongEl = doc.createElement('strong')
        if (Array.isArray(token.tokens) && token.tokens.length > 0) {
          renderInlineTokenList(doc, strongEl, token.tokens, opts)
        } else {
          strongEl.textContent = String(token.text || '')
        }
        parent.appendChild(strongEl)
        break
      }
      case 'em': {
        const emEl = doc.createElement('em')
        if (Array.isArray(token.tokens) && token.tokens.length > 0) {
          renderInlineTokenList(doc, emEl, token.tokens, opts)
        } else {
          emEl.textContent = String(token.text || '')
        }
        parent.appendChild(emEl)
        break
      }
      case 'del': {
        const delEl = doc.createElement('del')
        if (opts.delClass) delEl.className = opts.delClass
        if (Array.isArray(token.tokens) && token.tokens.length > 0) {
          renderInlineTokenList(doc, delEl, token.tokens, opts)
        } else {
          delEl.textContent = String(token.text || '')
        }
        parent.appendChild(delEl)
        break
      }
      case 'codespan': {
        const codeEl = doc.createElement('code')
        if (opts.codeClass) codeEl.className = opts.codeClass
        codeEl.textContent = String(token.text || '')
        parent.appendChild(codeEl)
        break
      }
      case 'br': {
        parent.appendChild(doc.createElement('br'))
        break
      }
      case 'escape': {
        parent.appendChild(doc.createTextNode(String(token.text || '')))
        break
      }
      case 'checkbox': {
        parent.appendChild(doc.createTextNode(token.checked ? '☑ ' : '☐ '))
        break
      }
      case 'html': {
        // Strictly inert text — NEVER inject raw HTML into the DOM!
        parent.appendChild(doc.createTextNode(String(token.raw ?? token.text ?? '')))
        break
      }
      case 'link': {
        const href = String(token.href || '').trim()
        const label = String(token.text || href)
        if (typeof opts.renderLink === 'function') {
          const customNode = opts.renderLink({
            href,
            text: label,
            tokens: token.tokens || null,
            raw: String(token.raw || label),
            autolink: Boolean(token.autolink),
            doc,
          })
          if (customNode) {
            parent.appendChild(customNode)
            break
          }
        }
        if (isSafeHttpUrl(href)) {
          const a = doc.createElement('a')
          if (opts.linkClass) a.className = opts.linkClass
          a.href = href
          a.target = '_blank'
          a.rel = 'noopener noreferrer'
          if (Array.isArray(token.tokens) && token.tokens.length > 0) {
            renderInlineTokenList(doc, a, token.tokens, opts)
          } else {
            a.textContent = label
          }
          parent.appendChild(a)
        } else {
          parent.appendChild(doc.createTextNode(label))
        }
        break
      }
      case 'image': {
        const alt = String(token.text || '图片').trim() || '图片'
        if (typeof opts.renderImage === 'function') {
          const customImg = opts.renderImage({
            href: String(token.href || '').trim(),
            alt,
            raw: String(token.raw || alt),
            doc,
          })
          if (customImg) {
            parent.appendChild(customImg)
            break
          }
        }
        parent.appendChild(doc.createTextNode(`[${alt}]`))
        break
      }
      case 'text': {
        if (Array.isArray(token.tokens) && token.tokens.length > 0) {
          renderInlineTokenList(doc, parent, token.tokens, opts)
        } else {
          parent.appendChild(doc.createTextNode(String(token.text ?? token.raw ?? '')))
        }
        break
      }
      default: {
        const fallback = String(token.raw ?? token.text ?? '')
        if (fallback) parent.appendChild(doc.createTextNode(fallback))
        break
      }
    }
  }
}

/**
 * Safely render Markdown inline tokens into `parent` via `createElement`/`createTextNode`.
 * Zero `innerHTML`. Powered by `marked`'s `Lexer.lexInline(..., { gfm: true })`.
 */
export function appendGfmInlineTokens(parent, textOrTokens, options = {}) {
  const doc = options.doc || parent?.ownerDocument || (typeof document !== 'undefined' ? document : null)
  if (!doc || !parent) return
  const tokens = Array.isArray(textOrTokens) ? textOrTokens : lexGfmInline(textOrTokens)
  renderInlineTokenList(doc, parent, tokens, options)
}
