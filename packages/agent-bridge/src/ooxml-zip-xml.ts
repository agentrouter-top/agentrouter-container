// Pure-Node ZIP & XML DOM helpers for OOXML (.xlsx) manipulation (zero external deps).
// Uses Node built-ins `node:zlib` (`crc32`, `deflateRawSync`, `inflateRawSync`).
import { crc32, deflateRawSync, inflateRawSync } from 'node:zlib'

const MAX_ZIP_ENTRY_BYTES = 128 * 1024 * 1024

export interface ZipEntry {
  name: string
  data: Buffer
}

export function readZipEntries(buf: Buffer): ZipEntry[] {
  const minOffset = Math.max(0, buf.length - 22 - 65_535)
  let eocdOffset = -1
  for (let pos = buf.length - 22; pos >= minOffset; pos -= 1) {
    if (buf.readUInt32LE(pos) === 0x06054b50) {
      eocdOffset = pos
      break
    }
  }
  if (eocdOffset === -1) {
    throw new Error('Invalid .xlsx/.zip archive: End of Central Directory record not found')
  }

  const totalEntries = buf.readUInt16LE(eocdOffset + 10)
  const cdOffset = buf.readUInt32LE(eocdOffset + 16)
  const entries: ZipEntry[] = []

  let cursor = cdOffset
  for (let i = 0; i < totalEntries; i += 1) {
    if (cursor + 46 > buf.length || buf.readUInt32LE(cursor) !== 0x02014b50) {
      throw new Error(`Invalid ZIP Central Directory header at offset ${cursor}`)
    }
    const method = buf.readUInt16LE(cursor + 10)
    const compressedSize = buf.readUInt32LE(cursor + 20)
    const uncompressedSize = buf.readUInt32LE(cursor + 24)
    const nameLen = buf.readUInt16LE(cursor + 28)
    const extraLen = buf.readUInt16LE(cursor + 30)
    const commentLen = buf.readUInt16LE(cursor + 32)
    const localHeaderOffset = buf.readUInt32LE(cursor + 42)
    const name = buf.subarray(cursor + 46, cursor + 46 + nameLen).toString('utf8')
    cursor += 46 + nameLen + extraLen + commentLen

    if (name.endsWith('/')) continue
    if (localHeaderOffset + 30 > buf.length || buf.readUInt32LE(localHeaderOffset) !== 0x04034b50) {
      throw new Error(`Invalid ZIP Local File Header for '${name}' at offset ${localHeaderOffset}`)
    }
    const localNameLen = buf.readUInt16LE(localHeaderOffset + 26)
    const localExtraLen = buf.readUInt16LE(localHeaderOffset + 28)
    const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen
    const compressedSlice = buf.subarray(dataStart, dataStart + compressedSize)

    if (uncompressedSize > MAX_ZIP_ENTRY_BYTES) {
      throw new Error(`ZIP entry '${name}' exceeds maximum safe size (${uncompressedSize} bytes)`)
    }

    let data: Buffer
    if (method === 0) {
      data = Buffer.from(compressedSlice)
    } else if (method === 8) {
      data = inflateRawSync(compressedSlice, { maxOutputLength: MAX_ZIP_ENTRY_BYTES })
    } else {
      throw new Error(`Unsupported ZIP compression method ${method} for '${name}'`)
    }
    entries.push({ name, data })
  }

  return entries
}

export function writeZipEntries(entries: readonly ZipEntry[]): Buffer {
  const localParts: Buffer[] = []
  const centralParts: Buffer[] = []
  let offset = 0

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, 'utf8')
    const raw = entry.data
    const checksum = crc32(raw) >>> 0
    const lower = entry.name.toLowerCase()
    const skipCompress =
      raw.length === 0 || lower.endsWith('.png') || lower.endsWith('.jpg') || lower.endsWith('.jpeg')
    const method = skipCompress ? 0 : 8
    const payload = skipCompress ? raw : deflateRawSync(raw, { level: 6 })

    const localHdr = Buffer.alloc(30)
    localHdr.writeUInt32LE(0x04034b50, 0)
    localHdr.writeUInt16LE(20, 4)
    localHdr.writeUInt16LE(0x0800, 6)
    localHdr.writeUInt16LE(method, 8)
    localHdr.writeUInt32LE(checksum, 14)
    localHdr.writeUInt32LE(payload.length, 18)
    localHdr.writeUInt32LE(raw.length, 22)
    localHdr.writeUInt16LE(nameBuf.length, 26)
    localParts.push(localHdr, nameBuf, payload)

    const cdHdr = Buffer.alloc(46)
    cdHdr.writeUInt32LE(0x02014b50, 0)
    cdHdr.writeUInt16LE(20, 4)
    cdHdr.writeUInt16LE(20, 6)
    cdHdr.writeUInt16LE(0x0800, 8)
    cdHdr.writeUInt16LE(method, 10)
    cdHdr.writeUInt32LE(checksum, 16)
    cdHdr.writeUInt32LE(payload.length, 20)
    cdHdr.writeUInt32LE(raw.length, 24)
    cdHdr.writeUInt16LE(nameBuf.length, 28)
    cdHdr.writeUInt32LE(offset, 42)
    centralParts.push(cdHdr, nameBuf)

    offset += localHdr.length + nameBuf.length + payload.length
  }

  const cdBuf = Buffer.concat(centralParts)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(entries.length, 8)
  eocd.writeUInt16LE(entries.length, 10)
  eocd.writeUInt32LE(cdBuf.length, 12)
  eocd.writeUInt32LE(offset, 16)

  return Buffer.concat([...localParts, cdBuf, eocd])
}

// ---------------------------------------------------------------------------
// Minimal Spec-Compliant XML DOM Parser & Serializer
// ---------------------------------------------------------------------------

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

function decodeXmlEntities(raw: string): string {
  return raw.replace(/&(#x[0-9a-fA-F]+|#\d+|amp|lt|gt|quot|apos);/g, (_m, ent: string) => {
    if (ent === 'amp') return '&'
    if (ent === 'lt') return '<'
    if (ent === 'gt') return '>'
    if (ent === 'quot') return '"'
    if (ent === 'apos') return "'"
    if (ent.startsWith('#x') || ent.startsWith('#X')) {
      return String.fromCodePoint(parseInt(ent.slice(2), 16))
    }
    if (ent.startsWith('#')) {
      return String.fromCodePoint(parseInt(ent.slice(1), 10))
    }
    return `&${ent};`
  })
}

function escapeXmlText(raw: string): string {
  return raw.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

function escapeXmlAttr(raw: string): string {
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
