// Zero-Browser, Linear-Time O(N) HTML -> Clean Markdown Extractor (`html-to-markdown.ts`).
// - Delegates HTML tokenization to `./html-scanner.ts` (ReDoS-proof single-pass O(N) scanning).
// - Supports UTF-8 and Chinese GBK / GB2312 / GB18030 via Node 24 native `TextDecoder('gb18030')`.
// - Recognizes WeChat MP (`mp.weixin.qq.com`) static HTML (`#activity-name`, `#js_name`, `#publish_time`,
//   `#js_content`, `data-src` image captions) as well as general `<article>`/`<main>` pages & GFM tables.
// - ETHICAL ANTI-BOT / CAPTCHA BOUNDARY (NON-NEGOTIABLE):
//   Detects Cloudflare Turnstile / reCAPTCHA / hCaptcha / WeChat `环境异常` / login walls and produces an
//   honest `gated_metadata_only` Markdown stub — NEVER solves, spoofs, waits out, or bypasses anti-bot gates!
import type { UrlIngestExtractionStatus } from '../../../../../packages/container-protocol/src/external-ingest.ts'
import {
  extractElementInnerHtmlById,
  extractElementInnerHtmlByTag,
  extractMetaContent,
  isTagNameBoundary,
  readAttrFromTagSlice,
  rewritePairedTagsLinear,
  stripHtmlCommentsLinear,
  stripTagsLinear,
} from './html-scanner.ts'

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

/** Detects charset from BOM, HTTP header, or `<meta charset>` (linear scan over first 4 KiB). */
export function decodeBytesWithCharset(
  bytes: Uint8Array,
  headerCharset?: string | null,
): { text: string; charset: string } {
  if (bytes.byteLength >= 3 && bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) {
    return { text: new TextDecoder('utf-8').decode(bytes), charset: 'utf-8' }
  }
  if (bytes.byteLength >= 2 && bytes[0] === 0xff && bytes[1] === 0xfe) {
    return { text: new TextDecoder('utf-16le').decode(bytes), charset: 'utf-16le' }
  }

  const headAscii = Buffer.from(bytes.subarray(0, 4096)).toString('latin1')
  const headLower = headAscii.toLowerCase()
  let metaCharset: string | null = null
  let pos = 0
  while (pos < headLower.length) {
    const lt = headLower.indexOf('<meta', pos)
    if (lt === -1) break
    if (!isTagNameBoundary(headLower[lt + 5])) {
      pos = lt + 5
      continue
    }
    const gt = headAscii.indexOf('>', lt + 5)
    if (gt === -1) break
    const slice = headAscii.slice(lt, gt + 1)
    const direct = readAttrFromTagSlice(slice, 'charset')
    if (direct) {
      metaCharset = normalizeCharsetName(direct)
      break
    }
    const equiv = readAttrFromTagSlice(slice, 'http-equiv')
    if (equiv && equiv.trim().toLowerCase() === 'content-type') {
      const content = readAttrFromTagSlice(slice, 'content') ?? ''
      const m = content.match(/charset\s*=\s*([a-zA-Z0-9._-]+)/i)
      if (m?.[1]) {
        metaCharset = normalizeCharsetName(m[1])
        break
      }
    }
    pos = gt + 1
  }

  const chosen = normalizeCharsetName(headerCharset) ?? metaCharset ?? 'utf-8'
  try {
    return { text: new TextDecoder(chosen, { fatal: false }).decode(bytes), charset: chosen }
  } catch {
    return { text: new TextDecoder('utf-8', { fatal: false }).decode(bytes), charset: 'utf-8' }
  }
}

export function decodeHtmlEntities(raw: string): string {
  if (!raw.includes('&')) return raw
  return raw.replace(/&(#x[0-9a-f]{1,6}|#\d{1,7}|[a-z]{2,10});/gi, (full, body: string) => {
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
  return decodeHtmlEntities(stripTagsLinear(html)).replace(/\s+/g, ' ').trim()
}

function escapeMdTableCell(raw: string): string {
  return String(raw ?? '').replace(/\|/g, '\\|').replace(/\r?\n+/g, ' ').trim()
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
  pageTitle?: string | null
}): string | null {
  for (const marker of ANTI_BOT_MARKERS) {
    if (marker.pattern.test(input.html)) return marker.reason
  }
  if (input.pageTitle && /^just a moment\.\.\.$/i.test(input.pageTitle.trim())) {
    return 'Cloudflare 等待验证页'
  }
  if (input.statusCode === 401 || input.statusCode === 403) {
    return `目标站点返回 HTTP ${input.statusCode} 访问受限（需要登录或授权验证）`
  }
  if (input.statusCode === 429) return '目标站点触发访问频率限制（HTTP 429）'
  if (input.statusCode === 503 && input.plainBodyLength < 400) {
    return '目标站点当前启用了临时防护或验证页（HTTP 503）'
  }
  return null
}

// ---- Linear HTML Fragment -> Markdown Converter ----------------------------------------------------------

const STRIP_BLOCK_TAGS = new Set([
  'script', 'style', 'noscript', 'template', 'svg', 'iframe', 'canvas', 'form', 'button',
])
const CHROME_TAGS = new Set(['nav', 'footer', 'aside'])
const TR_TAG_SET = new Set(['tr'])
const CELL_TAG_SET = new Set(['th', 'td'])
const PRE_TAG_SET = new Set(['pre'])
const TABLE_TAG_SET = new Set(['table'])
const LINK_TAG_SET = new Set(['a'])
const HEADING_TAG_SET = new Set(['h1', 'h2', 'h3', 'h4', 'h5', 'h6'])
const BLOCKQUOTE_TAG_SET = new Set(['blockquote'])
const INLINE_STYLE_TAG_SET = new Set(['code', 'strong', 'b', 'em', 'i'])
const LI_TAG_SET = new Set(['li'])

function convertTableToGfm(tableHtml: string): string {
  const rows: string[][] = []
  rewritePairedTagsLinear(tableHtml, TR_TAG_SET, (_t, _open, trInner) => {
    const cells: string[] = []
    rewritePairedTagsLinear(trInner, CELL_TAG_SET, (_ct, _cOpen, cellInner) => {
      cells.push(escapeMdTableCell(stripTagsToPlainText(cellInner)))
      return ''
    })
    if (cells.length > 0) rows.push(cells)
    return ''
  })
  if (rows.length === 0) return ''
  const colCount = Math.max(...rows.map((r) => r.length))
  const padRow = (r: string[]) =>
    `| ${Array.from({ length: colCount }, (_, i) => r[i] ?? '').join(' | ')} |`
  return `\n\n${[padRow(rows[0]!), `| ${Array.from({ length: colCount }, () => '---').join(' | ')} |`, ...rows.slice(1).map(padRow)].join('\n')}\n\n`
}

function replaceImgTagsLinear(html: string, baseUrl: string): string {
  const lower = html.toLowerCase()
  const out: string[] = []
  let pos = 0
  while (pos < lower.length) {
    const lt = lower.indexOf('<img', pos)
    if (lt === -1) {
      out.push(html.slice(pos))
      break
    }
    if (lt > pos) out.push(html.slice(pos, lt))
    if (!isTagNameBoundary(lower[lt + 4])) {
      out.push(html.slice(lt, lt + 4))
      pos = lt + 4
      continue
    }
    const gt = html.indexOf('>', lt + 4)
    if (gt === -1) {
      out.push(html.slice(lt))
      break
    }
    const slice = html.slice(lt, gt + 1)
    const rawSrc = readAttrFromTagSlice(slice, 'data-src') ?? readAttrFromTagSlice(slice, 'src')
    const rawAlt = readAttrFromTagSlice(slice, 'alt')
    const safeUrl = rawSrc ? sanitizeSafeHref(rawSrc, baseUrl) : null
    const alt = rawAlt ? decodeHtmlEntities(rawAlt).replace(/[\[\]]/g, '').trim() : ''
    if (safeUrl) out.push(`\n\n![${alt || '图片'}](${safeUrl})\n\n`)
    else if (alt) out.push(`[图片: ${alt}]`)
    pos = gt + 1
  }
  return out.join('')
}

function trimTrailingHorizWsPerLine(text: string): string {
  const lines = text.split('\n')
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!
    let end = line.length
    while (end > 0 && (line.charCodeAt(end - 1) === 32 || line.charCodeAt(end - 1) === 9)) {
      end -= 1
    }
    if (end !== line.length) {
      lines[i] = line.slice(0, end)
    }
  }
  return lines.join('\n')
}

function convertHtmlFragmentToMarkdown(fragmentHtml: string, baseUrl: string): string {
  let work = stripHtmlCommentsLinear(fragmentHtml)
  work = rewritePairedTagsLinear(work, STRIP_BLOCK_TAGS, () => '')

  const codeBlocks: string[] = []
  work = rewritePairedTagsLinear(work, PRE_TAG_SET, (_t, _open, inner) => {
    const codeText = decodeHtmlEntities(stripTagsLinear(inner)).replace(/\r\n/g, '\n').trimEnd()
    const token = `\u0000CODEBLOCK_${codeBlocks.length}\u0000`
    codeBlocks.push(`\n\n\`\`\`\n${codeText}\n\`\`\`\n\n`)
    return token
  })

  const tables: string[] = []
  work = rewritePairedTagsLinear(work, TABLE_TAG_SET, (_t, _open, inner) => {
    const mdTable = convertTableToGfm(inner)
    if (!mdTable) return ''
    const token = `\u0000TABLE_${tables.length}\u0000`
    tables.push(mdTable)
    return token
  })

  work = replaceImgTagsLinear(work, baseUrl)
  work = rewritePairedTagsLinear(work, LINK_TAG_SET, (_t, openTag, inner) => {
    const href = readAttrFromTagSlice(openTag, 'href')
    const label = stripTagsToPlainText(inner)
    const safeHref = href ? sanitizeSafeHref(href, baseUrl) : null
    if (!safeHref) return label
    return label ? `[${label}](${safeHref})` : safeHref
  })
  work = rewritePairedTagsLinear(work, HEADING_TAG_SET, (tag, _open, inner) => {
    const text = stripTagsToPlainText(inner)
    return text ? `\n\n${'#'.repeat(Number(tag[1]))} ${text}\n\n` : ''
  })
  work = rewritePairedTagsLinear(work, BLOCKQUOTE_TAG_SET, (_t, _open, inner) => {
    const text = stripTagsToPlainText(inner)
    return text ? `\n\n> ${text}\n\n` : ''
  })
  work = rewritePairedTagsLinear(work, INLINE_STYLE_TAG_SET, (tag, _open, inner) => {
    const text = stripTagsToPlainText(inner)
    if (!text) return ''
    if (tag === 'code') return `\`${text.replace(/`/g, "'")}\``
    if (tag === 'strong' || tag === 'b') return `**${text}**`
    return `*${text}*`
  })
  work = rewritePairedTagsLinear(work, LI_TAG_SET, (_t, _open, inner) => {
    const text = stripTagsToPlainText(inner)
    return text ? `\n- ${text}` : ''
  })

  work = work.replace(/<br\s{0,16}\/?>/gi, '\n')
  work = work.replace(/<hr\s{0,16}\/?>/gi, '\n\n---\n\n')
  work = work.replace(/<\/(p|div|section|article|ul|ol|dl|dt|dd|figure|figcaption|tr)>/gi, '\n\n')
  work = decodeHtmlEntities(stripTagsLinear(work))
  work = work.replace(/\u0000CODEBLOCK_(\d+)\u0000/g, (_m, idx: string) => codeBlocks[Number(idx)] ?? '')
  work = work.replace(/\u0000TABLE_(\d+)\u0000/g, (_m, idx: string) => tables[Number(idx)] ?? '')

  return trimTrailingHorizWsPerLine(work.replace(/\r\n/g, '\n'))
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
    ...(input.finalUrl !== input.sourceUrl ? [`| 最终链接 | ${escapeMdTableCell(input.finalUrl)} |`] : []),
    ...(input.author ? [`| 发布来源 | ${escapeMdTableCell(input.author)} |`] : []),
    ...(input.publishedAt ? [`| 发布时间 | ${escapeMdTableCell(input.publishedAt)} |`] : []),
    `| 采集时间 | ${formatCapturedTimestamp(input.capturedAt)} |`,
    `| 提取状态 | ${escapeMdTableCell(input.statusLabel)} |`,
  ]
  return [`# ${input.title}`, '', '| 采集信息 | 内容 |', '| --- | --- |', ...rows, '', '---', '', input.bodyMarkdown, ''].join('\n')
}

export function extractHtmlToMarkdown(input: HtmlExtractionInput): HtmlExtractionResult {
  const capturedAt = input.capturedAt ?? new Date()
  const { text: html, charset: detectedCharset } = decodeBytesWithCharset(
    input.bytes,
    input.headerCharset,
  )

  const isWechatMp = /mp\.weixin\.qq\.com/i.test(input.finalUrl) || html.includes('js_content')
  const wechatTitle = isWechatMp ? extractElementInnerHtmlById(html, 'activity-name') : null
  const wechatAuthor = isWechatMp ? extractElementInnerHtmlById(html, 'js_name') : null
  const wechatPub = isWechatMp ? extractElementInnerHtmlById(html, 'publish_time') : null
  const wechatContent = isWechatMp ? extractElementInnerHtmlById(html, 'js_content') : null

  const rawTitleInner = extractElementInnerHtmlByTag(html, 'title')
  const pageTitleText = rawTitleInner ? stripTagsToPlainText(rawTitleInner) : ''
  const rawH1Inner = extractElementInnerHtmlByTag(html, 'h1')
  const ogTitle = extractMetaContent(html, 'og:title', decodeHtmlEntities)
  const rawTitle =
    input.titleOverride?.trim() ||
    (wechatTitle ? stripTagsToPlainText(wechatTitle) : '') ||
    ogTitle ||
    pageTitleText ||
    (rawH1Inner ? stripTagsToPlainText(rawH1Inner) : '') ||
    new URL(input.finalUrl).hostname
  const title = rawTitle.slice(0, 180) || '网页采集文档'

  const author = wechatAuthor ? stripTagsToPlainText(wechatAuthor) || null : null
  const publishedAt = wechatPub ? stripTagsToPlainText(wechatPub) || null : null

  let primaryHtml: string
  if (wechatContent) {
    primaryHtml = wechatContent
  } else {
    const withoutChrome = rewritePairedTagsLinear(html, CHROME_TAGS, () => '')
    primaryHtml =
      extractElementInnerHtmlByTag(withoutChrome, 'article') ??
      extractElementInnerHtmlByTag(withoutChrome, 'main') ??
      extractElementInnerHtmlByTag(withoutChrome, 'body') ??
      withoutChrome
  }

  const bodyMarkdown = convertHtmlFragmentToMarkdown(primaryHtml, input.finalUrl)
  const gateReason = detectAntiBotGate({
    statusCode: input.statusCode,
    html,
    plainBodyLength: bodyMarkdown.length,
    pageTitle: pageTitleText,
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
