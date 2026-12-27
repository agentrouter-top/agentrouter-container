// Zero-Browser HTML -> Clean Markdown Extractor (`html-to-markdown.ts`).
// - Supports UTF-8 and Chinese GBK / GB2312 / GB18030 via Node 24 native `TextDecoder('gb18030')`.
// - Recognizes WeChat MP (`mp.weixin.qq.com`) static HTML (`#activity-name`, `#js_name`, `#publish_time`,
//   `#js_content`, `data-src` image captions) as well as general `<article>`/`<main>` pages & GFM tables.
// - ETHICAL ANTI-BOT / CAPTCHA BOUNDARY (NON-NEGOTIABLE):
//   Detects Cloudflare Turnstile / reCAPTCHA / hCaptcha / WeChat `环境异常` / login walls and produces an
//   honest `gated_metadata_only` Markdown stub — NEVER solves, spoofs, waits out, or bypasses anti-bot gates!
import type { UrlIngestExtractionStatus } from '../../../../../packages/container-protocol/src/external-ingest.ts'

export interface HtmlExtractionInput {
  bytes: Uint8Array
  sourceUrl: string
  finalUrl: string
  statusCode: number
  headerCharset?: string | null
  titleOverride?: string | null
  capturedAt?: Date
}

export interface HtmlExtractionResult {
  title: string
  author: string | null
  publishedAt: string | null
  detectedCharset: string
  extractionStatus: UrlIngestExtractionStatus
  gateReason: string | null
  markdown: string
}

const NAMED_ENTITIES: Readonly<Record<string, string>> = Object.freeze({
  amp: '&',
  lt: '<',
  gt: '>',
  quot: '"',
  apos: "'",
  nbsp: ' ',
  ensp: ' ',
  emsp: ' ',
  thinsp: ' ',
  ndash: '–',
  mdash: '—',
  hellip: '…',
  ldquo: '“',
  rdquo: '”',
  lsquo: '‘',
  rsquo: '’',
  laquo: '«',
  raquo: '»',
  copy: '©',
  reg: '®',
  trade: '™',
  middot: '·',
  bull: '•',
  times: '×',
  divide: '÷',
  yen: '¥',
})

function normalizeCharsetName(raw: string | null | undefined): string | null {
  if (!raw) return null
  const lower = raw.trim().toLowerCase().replace(/^["']|["']$/g, '')
  if (!lower) return null
  if (lower === 'utf8' || lower === 'utf-8') return 'utf-8'
  if (
    lower === 'gbk' ||
    lower === 'gb2312' ||
    lower === 'gb_2312' ||
    lower === 'gb_2312-80' ||
    lower === 'x-gbk' ||
    lower === 'csgb2312' ||
    lower === 'gb18030' ||
    lower === 'cp936' ||
    lower === 'ms936'
  ) {
    return 'gb18030'
  }
  if (lower === 'big5' || lower === 'big5-hkscs') return 'big5'
  if (lower === 'iso-8859-1' || lower === 'latin1' || lower === 'windows-1252') return 'windows-1252'
  return lower
}

/** Detects charset from BOM, HTTP header, or `<meta charset>` and decodes bytes cleanly. */
export function decodeBytesWithCharset(
  bytes: Uint8Array,
  headerCharset?: string | null,
): { text: string; charset: string } {
  // 1. BOM check
  if (bytes.byteLength >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    return { text: new TextDecoder('utf-8').decode(bytes), charset: 'utf-8' }
  }
  if (bytes.byteLength >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
    return { text: new TextDecoder('utf-16le').decode(bytes), charset: 'utf-16le' }
  }

  // 2. Peek first 4 KiB ASCII for `<meta charset>`
  const headAscii = Buffer.from(bytes.subarray(0, 4096)).toString('latin1')
  let metaCharset: string | null = null
  const metaDirect = headAscii.match(/<meta[^>]+charset\s*=\s*["']?\s*([a-zA-Z0-9._-]+)\s*["']?/i)
  if (metaDirect?.[1]) {
    metaCharset = normalizeCharsetName(metaDirect[1])
  } else {
    const metaEquiv = headAscii.match(
      /<meta[^>]+http-equiv\s*=\s*["']?content-type["']?[^>]+content\s*=\s*["'][^"']*charset=([a-zA-Z0-9._-]+)/i,
    )
    if (metaEquiv?.[1]) {
      metaCharset = normalizeCharsetName(metaEquiv[1])
    }
  }

  const chosen = normalizeCharsetName(headerCharset) ?? metaCharset ?? 'utf-8'
  try {
    return {
      text: new TextDecoder(chosen, { fatal: false }).decode(bytes),
      charset: chosen,
    }
  } catch {
    return {
      text: new TextDecoder('utf-8', { fatal: false }).decode(bytes),
      charset: 'utf-8',
    }
  }
}

export function decodeHtmlEntities(raw: string): string {
  return raw.replace(/&(#x[0-9a-f]+|#\d+|[a-z][a-z0-9]+);/gi, (full, body: string) => {
    const lower = body.toLowerCase()
    if (lower.startsWith('#x')) {
      const cp = Number.parseInt(lower.slice(2), 16)
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : full
    }
    if (lower.startsWith('#')) {
      const cp = Number.parseInt(lower.slice(1), 10)
      return Number.isFinite(cp) && cp > 0 && cp <= 0x10ffff ? String.fromCodePoint(cp) : full
    }
    return NAMED_ENTITIES[lower] ?? full
  })
}

function stripTagsToPlainText(html: string): string {
  return decodeHtmlEntities(html.replace(/<[^>]+>/g, ' '))
    .replace(/\s+/g, ' ')
    .trim()
}

function escapeMdTableCell(raw: string): string {
  return String(raw ?? '')
    .replace(/\|/g, '\\|')
    .replace(/\r?\n+/g, ' ')
    .trim()
}

function sanitizeSafeHref(rawHref: string, baseUrl: string): string | null {
  const trimmed = decodeHtmlEntities(rawHref).trim()
  if (!trimmed || trimmed.startsWith('#')) return null
  if (/^(?:javascript|data|vbscript|file):/i.test(trimmed)) return null
  try {
    const resolved = new URL(trimmed, baseUrl)
    if (resolved.protocol !== 'http:' && resolved.protocol !== 'https:') return null
    return resolved.toString()
  } catch {
    return null
  }
}

function formatCapturedTimestamp(date: Date): string {
  const y = date.getUTCFullYear()
  const m = String(date.getUTCMonth() + 1).padStart(2, '0')
  const d = String(date.getUTCDate()).padStart(2, '0')
  const hh = String(date.getUTCHours()).padStart(2, '0')
  const mm = String(date.getUTCMinutes()).padStart(2, '0')
  return `${y}-${m}-${d} ${hh}:${mm} UTC`
}

// ---- Ethical Anti-Bot / CAPTCHA / Gate Detector (NEVER bypasses!) ----------------------------------------

const ANTI_BOT_MARKERS: ReadonlyArray<{ pattern: RegExp; reason: string }> = [
  { pattern: /cf-turnstile|challenges\.cloudflare\.com\/turnstile/i, reason: 'Cloudflare Turnstile 人机验证' },
  { pattern: /\/cdn-cgi\/challenge-platform|cf-browser-verification|Attention Required!\s*\|\s*Cloudflare/i, reason: 'Cloudflare 访问验证保护' },
  { pattern: /<title[^>]*>\s*Just a moment\.\.\.\s*<\/title>/i, reason: 'Cloudflare 等待验证页' },
  { pattern: /g-recaptcha|recaptcha\/api\.js/i, reason: 'reCAPTCHA 人机验证' },
  { pattern: /h-captcha|hcaptcha\.com\/1\/api\.js/i, reason: 'hCaptcha 人机验证' },
  { pattern: /wappoc_appmsgcaptcha|当前环境异常，完成验证后即可继续访问|环境异常/i, reason: '微信公众平台环境验证保护' },
  { pattern: /请在微信客户端打开链接/i, reason: '仅限微信客户端内访问' },
  { pattern: /geetest|altcha-widget/i, reason: '第三方人机验证保护' },
]

export function detectAntiBotGate(input: {
  statusCode: number
  html: string
  plainBodyLength: number
}): string | null {
  for (const marker of ANTI_BOT_MARKERS) {
    if (marker.pattern.test(input.html)) {
      return marker.reason
    }
  }
  if (input.statusCode === 401 || input.statusCode === 403) {
    return `目标站点返回 HTTP ${input.statusCode} 访问受限（需要登录或授权验证）`
  }
  if (input.statusCode === 429) {
    return '目标站点触发访问频率限制（HTTP 429）'
  }
  if (input.statusCode === 503 && input.plainBodyLength < 400) {
    return '目标站点当前启用了临时防护或验证页（HTTP 503）'
  }
  return null
}

// ---- Balanced Element Extractor (handles nested <div> inside #js_content / <article>) --------------------

function extractElementInnerHtmlById(html: string, id: string): string | null {
  const openRe = new RegExp(
    `<([a-z][a-z0-9]*)\\b[^>]*\\bid\\s*=\\s*(?:"${id}"|'${id}'|${id}(?=[\\s>]))[^>]*>`,
    'i',
  )
  const match = openRe.exec(html)
  if (!match) return null
  const tagName = match[1]!.toLowerCase()
  const contentStart = match.index + match[0].length
  return sliceBalancedInnerHtml(html, tagName, contentStart)
}

function extractElementInnerHtmlByTag(html: string, tagName: string): string | null {
  const openRe = new RegExp(`<${tagName}\\b[^>]*>`, 'i')
  const match = openRe.exec(html)
  if (!match) return null
  const contentStart = match.index + match[0].length
  return sliceBalancedInnerHtml(html, tagName.toLowerCase(), contentStart)
}

function sliceBalancedInnerHtml(html: string, tagName: string, contentStart: number): string {
  const tokenRe = new RegExp(`<(\\/)?${tagName}\\b[^>]*>`, 'gi')
  tokenRe.lastIndex = contentStart
  let depth = 1
  let m: RegExpExecArray | null
  while ((m = tokenRe.exec(html)) !== null) {
    const isClose = Boolean(m[1])
    const selfClosing = !isClose && m[0].endsWith('/>')
    if (selfClosing) continue
    depth += isClose ? -1 : 1
    if (depth === 0) {
      return html.slice(contentStart, m.index)
    }
  }
  return html.slice(contentStart)
}

function extractMetaContent(html: string, nameOrProp: string): string | null {
  const re1 = new RegExp(
    `<meta[^>]+(?:property|name)\\s*=\\s*["']${nameOrProp}["'][^>]+content\\s*=\\s*["']([^"']+)["']`,
    'i',
  )
  const m1 = re1.exec(html)
  if (m1?.[1]) return decodeHtmlEntities(m1[1]).trim()
  const re2 = new RegExp(
    `<meta[^>]+content\\s*=\\s*["']([^"']+)["'][^>]+(?:property|name)\\s*=\\s*["']${nameOrProp}["']`,
    'i',
  )
  const m2 = re2.exec(html)
  if (m2?.[1]) return decodeHtmlEntities(m2[1]).trim()
  return null
}

function convertTableToGfm(tableHtml: string): string {
  const rows: string[][] = []
  const trRe = /<tr\b[^>]*>([\s\S]*?)<\/tr>/gi
  let trMatch: RegExpExecArray | null
  while ((trMatch = trRe.exec(tableHtml)) !== null) {
    const cells: string[] = []
    const cellRe = /<t[hd]\b[^>]*>([\s\S]*?)<\/t[hd]>/gi
    let cellMatch: RegExpExecArray | null
    while ((cellMatch = cellRe.exec(trMatch[1]!)) !== null) {
      cells.push(escapeMdTableCell(stripTagsToPlainText(cellMatch[1]!)))
    }
    if (cells.length > 0) {
      rows.push(cells)
    }
  }
  if (rows.length === 0) return ''
  const colCount = Math.max(...rows.map((r) => r.length))
  const padRow = (r: string[]) =>
    `| ${Array.from({ length: colCount }, (_, i) => r[i] ?? '').join(' | ')} |`
  const header = padRow(rows[0]!)
  const sep = `| ${Array.from({ length: colCount }, () => '---').join(' | ')} |`
  const body = rows.slice(1).map(padRow)
  return `\n\n${[header, sep, ...body].join('\n')}\n\n`
}

function convertHtmlFragmentToMarkdown(fragmentHtml: string, baseUrl: string): string {
  let work = fragmentHtml
    .replace(/<!--[\s\S]*?-->/g, '')
    .replace(/<(script|style|noscript|template|svg|iframe|canvas|form|button)\b[^>]*>[\s\S]*?<\/\1>/gi, '')

  // Preserve fenced code blocks before inline transforms
  const codeBlocks: string[] = []
  work = work.replace(/<pre\b[^>]*>([\s\S]*?)<\/pre>/gi, (_m, inner: string) => {
    const codeText = decodeHtmlEntities(inner.replace(/<\/?code\b[^>]*>/gi, '').replace(/<[^>]+>/g, ''))
      .replace(/\r\n/g, '\n')
      .trimEnd()
    const token = `\u0000CODEBLOCK_${codeBlocks.length}\u0000`
    codeBlocks.push(`\n\n\`\`\`\n${codeText}\n\`\`\`\n\n`)
    return token
  })

  // Convert GFM tables
  const tables: string[] = []
  work = work.replace(/<table\b[^>]*>([\s\S]*?)<\/table>/gi, (full) => {
    const mdTable = convertTableToGfm(full)
    if (!mdTable) return ''
    const token = `\u0000TABLE_${tables.length}\u0000`
    tables.push(mdTable)
    return token
  })

  // Images (including WeChat MP `data-src`)
  work = work.replace(/<img\b([^>]*)>/gi, (_m, attrs: string) => {
    const srcMatch =
      attrs.match(/\bdata-src\s*=\s*["']([^"']+)["']/i) ??
      attrs.match(/\bsrc\s*=\s*["']([^"']+)["']/i)
    const altMatch = attrs.match(/\balt\s*=\s*["']([^"']*)["']/i)
    const safeUrl = srcMatch?.[1] ? sanitizeSafeHref(srcMatch[1], baseUrl) : null
    const alt = altMatch?.[1] ? decodeHtmlEntities(altMatch[1]).replace(/[\[\]]/g, '').trim() : ''
    if (safeUrl) {
      return `\n\n![${alt || '图片'}](${safeUrl})\n\n`
    }
    return alt ? `[图片: ${alt}]` : ''
  })

  // Links (strictly http:/https: only; strips javascript:/data:)
  work = work.replace(
    /<a\b[^>]*\bhref\s*=\s*["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi,
    (_m, href: string, inner: string) => {
      const label = stripTagsToPlainText(inner)
      const safeHref = sanitizeSafeHref(href, baseUrl)
      if (!safeHref) return label
      return label ? `[${label}](${safeHref})` : safeHref
    },
  )

  // Headings
  work = work.replace(/<h([1-6])\b[^>]*>([\s\S]*?)<\/h\1>/gi, (_m, lvl: string, inner: string) => {
    const text = stripTagsToPlainText(inner)
    if (!text) return ''
    return `\n\n${'#'.repeat(Number(lvl))} ${text}\n\n`
  })

  // Blockquotes
  work = work.replace(/<blockquote\b[^>]*>([\s\S]*?)<\/blockquote>/gi, (_m, inner: string) => {
    const text = stripTagsToPlainText(inner)
    if (!text) return ''
    return `\n\n> ${text}\n\n`
  })

  // Inline code, strong, emphasis
  work = work.replace(/<code\b[^>]*>([\s\S]*?)<\/code>/gi, (_m, inner: string) => {
    const text = decodeHtmlEntities(inner.replace(/<[^>]+>/g, '')).replace(/`/g, "'").trim()
    return text ? `\`${text}\`` : ''
  })
  work = work.replace(/<(strong|b)\b[^>]*>([\s\S]*?)<\/\1>/gi, (_m, _t: string, inner: string) => {
    const text = stripTagsToPlainText(inner)
    return text ? `**${text}**` : ''
  })
  work = work.replace(/<(em|i)\b[^>]*>([\s\S]*?)<\/\1>/gi, (_m, _t: string, inner: string) => {
    const text = stripTagsToPlainText(inner)
    return text ? `*${text}*` : ''
  })

  // Lists & line/paragraph breaks
  work = work.replace(/<li\b[^>]*>([\s\S]*?)<\/li>/gi, (_m, inner: string) => {
    const text = stripTagsToPlainText(inner)
    return text ? `\n- ${text}` : ''
  })
  work = work.replace(/<br\s*\/?>/gi, '\n')
  work = work.replace(/<hr\s*\/?>/gi, '\n\n---\n\n')
  work = work.replace(/<\/(p|div|section|article|ul|ol|dl|dt|dd|figure|figcaption|tr)>/gi, '\n\n')

  // Strip remaining HTML tags and decode entities
  work = decodeHtmlEntities(work.replace(/<[^>]+>/g, ''))

  // Restore code blocks and tables
  work = work.replace(/\u0000CODEBLOCK_(\d+)\u0000/g, (_m, idx: string) => codeBlocks[Number(idx)] ?? '')
  work = work.replace(/\u0000TABLE_(\d+)\u0000/g, (_m, idx: string) => tables[Number(idx)] ?? '')

  // Normalize blank lines and trailing whitespace
  return work
    .replace(/\r\n/g, '\n')
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim()
}

function buildArchiveMarkdown(input: {
  title: string
  sourceUrl: string
  finalUrl: string
  capturedAt: Date
  statusLabel: string
  author?: string | null
  publishedAt?: string | null
  bodyMarkdown: string
}): string {
  const rows: string[] = [
    `| 原始链接 | ${escapeMdTableCell(input.sourceUrl)} |`,
    ...(input.finalUrl !== input.sourceUrl
      ? [`| 最终链接 | ${escapeMdTableCell(input.finalUrl)} |`]
      : []),
    ...(input.author ? [`| 发布来源 | ${escapeMdTableCell(input.author)} |`] : []),
    ...(input.publishedAt ? [`| 发布时间 | ${escapeMdTableCell(input.publishedAt)} |`] : []),
    `| 采集时间 | ${formatCapturedTimestamp(input.capturedAt)} |`,
    `| 提取状态 | ${escapeMdTableCell(input.statusLabel)} |`,
  ]
  return [
    `# ${input.title}`,
    '',
    '| 采集信息 | 内容 |',
    '| --- | --- |',
    ...rows,
    '',
    '---',
    '',
    input.bodyMarkdown,
    '',
  ].join('\n')
}

export function extractHtmlToMarkdown(input: HtmlExtractionInput): HtmlExtractionResult {
  const capturedAt = input.capturedAt ?? new Date()
  const { text: html, charset: detectedCharset } = decodeBytesWithCharset(
    input.bytes,
    input.headerCharset,
  )

  // Detect WeChat MP article fields if present
  const isWechatMp =
    /mp\.weixin\.qq\.com/i.test(input.finalUrl) || /\bid\s*=\s*["']js_content["']/i.test(html)
  const wechatTitle = isWechatMp ? extractElementInnerHtmlById(html, 'activity-name') : null
  const wechatAuthor = isWechatMp ? extractElementInnerHtmlById(html, 'js_name') : null
  const wechatPub = isWechatMp ? extractElementInnerHtmlById(html, 'publish_time') : null
  const wechatContent = isWechatMp ? extractElementInnerHtmlById(html, 'js_content') : null

  const titleMatch = html.match(/<title\b[^>]*>([\s\S]*?)<\/title>/i)
  const h1Match = html.match(/<h1\b[^>]*>([\s\S]*?)<\/h1>/i)
  const ogTitle = extractMetaContent(html, 'og:title')
  const rawTitle =
    input.titleOverride?.trim() ||
    (wechatTitle ? stripTagsToPlainText(wechatTitle) : '') ||
    ogTitle ||
    (titleMatch?.[1] ? stripTagsToPlainText(titleMatch[1]) : '') ||
    (h1Match?.[1] ? stripTagsToPlainText(h1Match[1]) : '') ||
    new URL(input.finalUrl).hostname
  const title = rawTitle.slice(0, 180) || '网页采集文档'

  const author = wechatAuthor ? stripTagsToPlainText(wechatAuthor) || null : null
  const publishedAt = wechatPub ? stripTagsToPlainText(wechatPub) || null : null

  // Select primary content fragment
  let primaryHtml: string
  if (wechatContent) {
    primaryHtml = wechatContent
  } else {
    const cleaned = html
      .replace(/<(nav|footer|aside)\b[^>]*>[\s\S]*?<\/\1>/gi, '')
    primaryHtml =
      extractElementInnerHtmlByTag(cleaned, 'article') ??
      extractElementInnerHtmlByTag(cleaned, 'main') ??
      extractElementInnerHtmlByTag(cleaned, 'body') ??
      cleaned
  }

  const bodyMarkdown = convertHtmlFragmentToMarkdown(primaryHtml, input.finalUrl)

  // Ethical anti-bot / CAPTCHA / login-wall check (NEVER bypasses!)
  const gateReason = detectAntiBotGate({
    statusCode: input.statusCode,
    html,
    plainBodyLength: bodyMarkdown.length,
  })

  if (gateReason) {
    const stubBody = [
      `> **提示：**目标网页当前受「${gateReason}」保护。系统严格遵守站点访问规则，**不会绕过验证码或反爬验证**，本次仅归档链接与基础元信息。`,
      '',
      '如需将该页面正文纳入项目资料，建议：',
      '1. 在浏览器中打开原链接后复制正文内容粘贴到对话或文档中；',
      '2. 或将页面打印/导出为 PDF 后直接上传到项目资料区。',
    ].join('\n')

    return {
      title,
      author,
      publishedAt,
      detectedCharset,
      extractionStatus: 'gated_metadata_only',
      gateReason,
      markdown: buildArchiveMarkdown({
        title,
        sourceUrl: input.sourceUrl,
        finalUrl: input.finalUrl,
        capturedAt,
        statusLabel: '访问受限（仅归档元信息，未绕过验证）',
        author,
        publishedAt,
        bodyMarkdown: stubBody,
      }),
    }
  }

  return {
    title,
    author,
    publishedAt,
    detectedCharset,
    extractionStatus: 'extracted',
    gateReason: null,
    markdown: buildArchiveMarkdown({
      title,
      sourceUrl: input.sourceUrl,
      finalUrl: input.finalUrl,
      capturedAt,
      statusLabel: '正文已提取',
      author,
      publishedAt,
      bodyMarkdown: bodyMarkdown || '（页面未检测到可提取的正文文本。）',
    }),
  }
}

/** Wraps plain text, Markdown, or JSON fetched via `url_ingest` with clean front-matter. */
export function wrapTextFetchToMarkdown(input: {
  bytes: Uint8Array
  sourceUrl: string
  finalUrl: string
  baseMimeType: string
  headerCharset?: string | null
  titleOverride?: string | null
  capturedAt?: Date
}): { title: string; markdown: string; detectedCharset: string } {
  const { text, charset } = decodeBytesWithCharset(input.bytes, input.headerCharset)
  const fallbackName =
    new URL(input.finalUrl).pathname.split('/').filter(Boolean).pop() ||
    new URL(input.finalUrl).hostname
  const title = (input.titleOverride?.trim() || fallbackName || '网页文本采集').slice(0, 180)
  const bodyMarkdown =
    input.baseMimeType === 'application/json'
      ? `\`\`\`json\n${text.trim()}\n\`\`\``
      : text.trim() || '（空文档）'

  return {
    title,
    detectedCharset: charset,
    markdown: buildArchiveMarkdown({
      title,
      sourceUrl: input.sourceUrl,
      finalUrl: input.finalUrl,
      capturedAt: input.capturedAt ?? new Date(),
      statusLabel: '原文已归档',
      bodyMarkdown,
    }),
  }
}
