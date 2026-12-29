// Pure-Node ZIP & XML DOM helpers for OOXML (.xlsx/.docx/.pptx) manipulation (zero external deps).
export {
  MAX_TOTAL_ZIP_BYTES,
  MAX_ZIP_ENTRIES,
  MAX_ZIP_ENTRY_BYTES,
  readZipEntries,
  writeZipEntries,
  type ZipEntry,
} from './ooxml-zip.ts'

// XML 1.0 illegal control characters (0x00-0x08, 0x0B, 0x0C, 0x0E-0x1F, 0xFFFE, 0xFFFF) + lone UTF-16 surrogates
const ILLEGAL_XML_10_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g
const LONE_SURROGATE_RE =
  /[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/g

export interface XmlElement {
  kind: 'element'
  name: string
  attrs: Array<[string, string]>
  children: XmlNode[]
}

export interface XmlText {
  kind: 'text'
  value: string
}

export type XmlNode = XmlElement | XmlText

export function stripIllegalXml10Chars(raw: string): string {
  return raw.replace(ILLEGAL_XML_10_RE, '').replace(LONE_SURROGATE_RE, '')
}

export function decodeXmlEntities(raw: string): string {
  return raw.replace(/&(#[xX][0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/g, (match, ent: string) => {
    if (ent === 'amp') return '&'
    if (ent === 'lt') return '<'
    if (ent === 'gt') return '>'
    if (ent === 'quot') return '"'
    if (ent === 'apos') return "'"
    if (ent.startsWith('#')) {
      const isHex = ent[1] === 'x' || ent[1] === 'X'
      const cp = Number.parseInt(ent.slice(isHex ? 2 : 1), isHex ? 16 : 10)
      if (!Number.isInteger(cp) || cp < 0 || cp > 0x10ffff || (cp >= 0xd800 && cp <= 0xdfff)) {
        return match
      }
      return String.fromCodePoint(cp)
    }
    return match
  })
}

export function escapeXmlText(raw: string): string {
  return stripIllegalXml10Chars(raw)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
}

export function escapeXmlAttr(raw: string): string {
  return escapeXmlText(raw).replace(/"/g, '&quot;').replace(/\r/g, '&#13;').replace(/\n/g, '&#10;')
}

export function parseXmlDocument(xml: string): XmlElement {
  const len = xml.length
  let pos = xml.charCodeAt(0) === 0xfeff ? 1 : 0
  const stack: XmlElement[] = []
  let root: XmlElement | null = null

  const parseAttrs = (): { attrs: Array<[string, string]>; selfClosing: boolean } => {
    const attrs: Array<[string, string]> = []
    while (pos < len) {
      while (pos < len && /\s/.test(xml[pos]!)) pos += 1
      if (pos >= len) break
      if (xml[pos] === '/' && xml[pos + 1] === '>') {
        pos += 2
        return { attrs, selfClosing: true }
      }
      if (xml[pos] === '>') {
        pos += 1
        return { attrs, selfClosing: false }
      }
      const nameStart = pos
      while (pos < len && !/[\s=/>]/.test(xml[pos]!)) pos += 1
      const attrName = xml.slice(nameStart, pos)
      while (pos < len && /\s/.test(xml[pos]!)) pos += 1
      let attrVal = ''
      if (xml[pos] === '=') {
        pos += 1
        while (pos < len && /\s/.test(xml[pos]!)) pos += 1
        const quote = xml[pos]
        if (quote === '"' || quote === "'") {
          pos += 1
          const valStart = pos
          const endIdx = xml.indexOf(quote, pos)
          if (endIdx === -1) throw new Error(`Unterminated XML attribute value for ${attrName}`)
          attrVal = decodeXmlEntities(xml.slice(valStart, endIdx))
          pos = endIdx + 1
        }
      }
      if (attrName) attrs.push([attrName, attrVal])
    }
    return { attrs, selfClosing: false }
  }

  while (pos < len) {
    const lt = xml.indexOf('<', pos)
    if (lt === -1) break
    if (lt > pos && stack.length > 0) {
      const rawText = xml.slice(pos, lt)
      if (rawText.length > 0) {
        stack[stack.length - 1]!.children.push({ kind: 'text', value: decodeXmlEntities(rawText) })
      }
    }
    pos = lt

    if (xml.startsWith('<!--', pos)) {
      const end = xml.indexOf('-->', pos + 4)
      if (end === -1) throw new Error('Unterminated XML comment')
      pos = end + 3
      continue
    }
    if (xml.startsWith('<?', pos)) {
      const end = xml.indexOf('?>', pos + 2)
      if (end === -1) throw new Error('Unterminated XML processing instruction')
      pos = end + 2
      continue
    }
    if (xml.startsWith('<![CDATA[', pos)) {
      const end = xml.indexOf(']]>', pos + 9)
      if (end === -1) throw new Error('Unterminated XML CDATA section')
      if (stack.length > 0) {
        stack[stack.length - 1]!.children.push({ kind: 'text', value: xml.slice(pos + 9, end) })
      }
      pos = end + 3
      continue
    }
    if (xml.startsWith('<!', pos)) {
      const end = xml.indexOf('>', pos + 2)
      if (end === -1) throw new Error('Unterminated XML declaration')
      pos = end + 1
      continue
    }
    if (xml.startsWith('</', pos)) {
      const end = xml.indexOf('>', pos + 2)
      if (end === -1) throw new Error('Unterminated XML closing tag')
      stack.pop()
      pos = end + 1
      continue
    }

    pos += 1
    const tagStart = pos
    while (pos < len && !/[\s/>]/.test(xml[pos]!)) pos += 1
    const tagName = xml.slice(tagStart, pos)
    const { attrs, selfClosing } = parseAttrs()
    const el: XmlElement = { kind: 'element', name: tagName, attrs, children: [] }
    if (stack.length > 0) {
      stack[stack.length - 1]!.children.push(el)
    } else {
      root = el
    }
    if (!selfClosing) stack.push(el)
  }

  if (!root) throw new Error('Empty or invalid XML document')
  return root
}

function serializeXmlNode(node: XmlNode): string {
  if (node.kind === 'text') return escapeXmlText(node.value)
  const attrStr =
    node.attrs.length > 0
      ? ' ' + node.attrs.map(([k, v]) => `${k}="${escapeXmlAttr(v)}"`).join(' ')
      : ''
  if (node.children.length === 0) return `<${node.name}${attrStr}/>`
  return `<${node.name}${attrStr}>${node.children.map(serializeXmlNode).join('')}</${node.name}>`
}

export function serializeXmlDocument(root: XmlElement): Buffer {
  return Buffer.from(
    `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n${serializeXmlNode(root)}`,
    'utf8',
  )
}

export function cloneXmlElement(el: XmlElement): XmlElement {
  return {
    kind: 'element',
    name: el.name,
    attrs: el.attrs.map(([k, v]) => [k, v]),
    children: el.children.map((ch) => (ch.kind === 'text' ? { ...ch } : cloneXmlElement(ch))),
  }
}

export function xmlLocalName(name: string): string {
  const idx = name.indexOf(':')
  return idx === -1 ? name : name.slice(idx + 1)
}

export function getAttr(el: XmlElement, localOrFull: string): string | undefined {
  for (const [k, v] of el.attrs) {
    if (k === localOrFull || xmlLocalName(k) === localOrFull) return v
  }
  return undefined
}

export function setAttr(el: XmlElement, name: string, value: string): void {
  for (let i = 0; i < el.attrs.length; i += 1) {
    if (el.attrs[i]![0] === name || xmlLocalName(el.attrs[i]![0]) === xmlLocalName(name)) {
      el.attrs[i] = [el.attrs[i]![0], value]
      return
    }
  }
  el.attrs.push([name, value])
}

export function childElements(el: XmlElement, localName?: string): XmlElement[] {
  const out: XmlElement[] = []
  for (const ch of el.children) {
    if (ch.kind === 'element' && (!localName || xmlLocalName(ch.name) === localName)) out.push(ch)
  }
  return out
}

export function firstChildElement(el: XmlElement, localName: string): XmlElement | undefined {
  for (const ch of el.children) {
    if (ch.kind === 'element' && xmlLocalName(ch.name) === localName) return ch
  }
  return undefined
}

export function walkElements(el: XmlElement, visitor: (node: XmlElement) => void): void {
  visitor(el)
  for (const ch of el.children) {
    if (ch.kind === 'element') walkElements(ch, visitor)
  }
}

export function getElementText(el: XmlElement): string {
  let out = ''
  for (const ch of el.children) {
    if (ch.kind === 'text') out += ch.value
  }
  return out
}

export function setElementText(el: XmlElement, text: string): void {
  el.children = [{ kind: 'text', value: text }]
}

/** Canonical XML signature ignoring insignificant formatting whitespace (preserves xml:space="preserve"). */
export function canonicalXmlSignature(el: XmlElement | undefined): string {
  if (!el) return ''
  const sortedAttrs = [...el.attrs].sort((a, b) => a[0].localeCompare(b[0]))
  const attrStr =
    sortedAttrs.length > 0
      ? ' ' + sortedAttrs.map(([k, v]) => `${k}="${escapeXmlAttr(v)}"`).join(' ')
      : ''
  const preserveSpace = getAttr(el, 'space') === 'preserve'
  const childStrs: string[] = []
  for (const ch of el.children) {
    if (ch.kind === 'text') {
      if (preserveSpace || ch.value.trim().length > 0) childStrs.push(escapeXmlText(ch.value))
    } else {
      childStrs.push(canonicalXmlSignature(ch))
    }
  }
  if (childStrs.length === 0) return `<${xmlLocalName(el.name)}${attrStr}/>`
  return `<${xmlLocalName(el.name)}${attrStr}>${childStrs.join('')}</${xmlLocalName(el.name)}>`
}
