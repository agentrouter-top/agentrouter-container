// XML 1.0 text sanitization (control chars + unpaired UTF-16 surrogates), entity decoding,
// Excel serial date conversion, and A1 cell/range coordinate helpers.

const XML10_ILLEGAL_CTRL_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g

/**
 * Strips XML 1.0 illegal control characters and unpaired UTF-16 surrogates while preserving
 * valid whitespace (`\t`, `\n`, `\r`) and valid surrogate pairs (CJK Ext-B, emoji).
 */
export function stripXmlControlChars(value) {
  const str = String(value ?? '')
  if (!str) return ''
  let out = ''
  for (let i = 0; i < str.length; i += 1) {
    const code = str.charCodeAt(i)
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < str.length ? str.charCodeAt(i + 1) : 0
      if (next >= 0xdc00 && next <= 0xdfff) {
        out += str[i] + str[i + 1]
        i += 1
      }
      continue
    }
    if (code >= 0xdc00 && code <= 0xdfff) continue
    out += str[i]
  }
  return out.replace(XML10_ILLEGAL_CTRL_RE, '')
}

export function escapeXml(value) {
  return stripXmlControlChars(value)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')
}

function safeFromCodePoint(code, fallback) {
  if (!Number.isInteger(code) || code < 0 || code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) {
    return fallback
  }
  return String.fromCodePoint(code)
}

export function decodeXmlEntities(text) {
  return String(text ?? '').replace(
    /&(#[xX][0-9a-fA-F]+|#[0-9]+|amp|lt|gt|quot|apos);/g,
    (full, entity) => {
      switch (entity) {
        case 'amp':
          return '&'
        case 'lt':
          return '<'
        case 'gt':
          return '>'
        case 'quot':
          return '"'
        case 'apos':
          return "'"
        default: {
          if (entity.startsWith('#x') || entity.startsWith('#X')) {
            return safeFromCodePoint(Number.parseInt(entity.slice(2), 16), full)
          }
          if (entity.startsWith('#')) {
            return safeFromCodePoint(Number.parseInt(entity.slice(1), 10), full)
          }
          return full
        }
      }
    },
  )
}

export function excelSerialToIsoDate(serial) {
  if (typeof serial !== 'number' || !Number.isFinite(serial) || serial <= 0) return ''
  const totalMinutes = Math.round(serial * 1440)
  const wholeDays = Math.floor(totalMinutes / 1440)
  const remMinutes = totalMinutes - wholeDays * 1440
  if (wholeDays === 0) {
    const hh = String(Math.floor(remMinutes / 60)).padStart(2, '0')
    const mm = String(remMinutes % 60).padStart(2, '0')
    return `${hh}:${mm}`
  }
  // Account for Excel 1900 leap-year bug (serial 60 = bogus 1900-02-29).
  const epochMs = wholeDays >= 60 ? Date.UTC(1899, 11, 30) : Date.UTC(1899, 11, 31)
  const dt = new Date(epochMs + wholeDays * 86_400_000)
  const year = dt.getUTCFullYear()
  const month = String(dt.getUTCMonth() + 1).padStart(2, '0')
  const day = String(dt.getUTCDate()).padStart(2, '0')
  if (remMinutes === 0) return `${year}-${month}-${day}`
  const hh = String(Math.floor(remMinutes / 60)).padStart(2, '0')
  const mm = String(remMinutes % 60).padStart(2, '0')
  return `${year}-${month}-${day} ${hh}:${mm}`
}

export function colLettersToIndex(letters) {
  let idx = 0
  for (let i = 0; i < letters.length; i++) {
    const code = letters.charCodeAt(i)
    if (code >= 65 && code <= 90) idx = idx * 26 + (code - 64)
    else if (code >= 97 && code <= 122) idx = idx * 26 + (code - 96)
  }
  return idx - 1
}

export function indexToColLetters(index) {
  let n = index + 1
  let out = ''
  while (n > 0) {
    const rem = (n - 1) % 26
    out = String.fromCharCode(65 + rem) + out
    n = Math.floor((n - 1) / 26)
  }
  return out
}

export function parseCellRef(ref) {
  const m = String(ref || '').trim().match(/^\$?([A-Za-z]+)\$?(\d+)$/)
  if (!m) return null
  const c = colLettersToIndex(m[1])
  const r = Number.parseInt(m[2], 10) - 1
  if (!Number.isInteger(r) || r < 0 || !Number.isInteger(c) || c < 0) return null
  return { r, c }
}

export function parseMergeRange(ref) {
  const str = String(ref || '').trim()
  const colonIdx = str.indexOf(':')
  if (colonIdx <= 0) return null
  const start = parseCellRef(str.slice(0, colonIdx))
  const end = parseCellRef(str.slice(colonIdx + 1))
  if (!start || !end) return null
  const sr = Math.min(start.r, end.r)
  const sc = Math.min(start.c, end.c)
  const er = Math.max(start.r, end.r)
  const ec = Math.max(start.c, end.c)
  if (sr === er && sc === ec) return null
  return { s: { r: sr, c: sc }, e: { r: er, c: ec } }
}
