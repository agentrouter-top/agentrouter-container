// Minimal XML 1.0 safe helpers for S3 responses & multipart payloads (zero external deps).

const XML10_ILLEGAL_CTRL_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g
const LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g
const XML_ENTITY_RE = /&(#x[0-9a-fA-F]+|#X[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/g

function escapeRegexLiteral(raw: string): string {
  return raw.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

export function escapeXml(raw: string): string {
  return raw
    .replace(XML10_ILLEGAL_CTRL_RE, '')
    .replace(LONE_SURROGATE_RE, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')
}

export function unescapeXml(raw: string): string {
  return raw.replace(XML_ENTITY_RE, (full, entity: string) => {
    switch (entity) {
      case 'lt':
        return '<'
      case 'gt':
        return '>'
      case 'quot':
        return '"'
      case 'apos':
        return "'"
      case 'amp':
        return '&'
      default: {
        const codePoint =
          entity.startsWith('#x') || entity.startsWith('#X')
            ? Number.parseInt(entity.slice(2), 16)
            : Number.parseInt(entity.slice(1), 10)
        if (
          !Number.isFinite(codePoint) ||
          codePoint <= 0 ||
          codePoint > 0x10ffff ||
          (codePoint >= 0xd800 && codePoint <= 0xdfff)
        ) {
          return full
        }
        return String.fromCodePoint(codePoint)
      }
    }
  })
}

export function extractXmlTag(
  xml: string,
  tagName: string,
  options?: { trim?: boolean },
): string | undefined {
  const safeTag = escapeRegexLiteral(tagName)
  const re = new RegExp(`<${safeTag}(?:\\s[^>]*)?>([\\s\\S]*?)</${safeTag}>`, 'i')
  const match = re.exec(xml)
  if (match?.[1] === undefined) return undefined
  const trim = options?.trim ?? true
  return unescapeXml(trim ? match[1].trim() : match[1])
}

export function extractAllXmlTags(
  xml: string,
  tagName: string,
  options?: { trim?: boolean },
): string[] {
  const safeTag = escapeRegexLiteral(tagName)
  const re = new RegExp(`<${safeTag}(?:\\s[^>]*)?>([\\s\\S]*?)</${safeTag}>`, 'gi')
  const trim = options?.trim ?? true
  const results: string[] = []
  let match: RegExpExecArray | null
  while ((match = re.exec(xml)) !== null) {
    if (match[1] !== undefined) {
      results.push(unescapeXml(trim ? match[1].trim() : match[1]))
    }
  }
  return results
}

export function parseS3XmlError(body: string): { code?: string; message?: string } | null {
  if (!body || !/<Error[\s>]/i.test(body)) return null
  const code = extractXmlTag(body, 'Code')
  const message = extractXmlTag(body, 'Message')
  if (!code && !message) return null
  return { code, message }
}

export function normalizeEtag(raw: string | null | undefined): string | undefined {
  if (!raw) return undefined
  const trimmed = raw.trim()
  if (!trimmed) return undefined
  return trimmed.replace(/^"+|"+$/g, '')
}

export function formatEtagForXml(raw: string): string {
  const clean = raw.trim().replace(/^"+|"+$/g, '')
  if (!clean) {
    throw new Error('Multipart part ETag cannot be empty')
  }
  return `"${clean}"`
}
