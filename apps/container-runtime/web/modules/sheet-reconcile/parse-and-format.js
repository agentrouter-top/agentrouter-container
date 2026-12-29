// Pure deterministic financial reconciliation engine:
// - Integer fen arithmetic (zero IEEE-754 float drift)
// - Bilingual header auto-mapper + generic tabular fallback
// - 3-pass cross-sheet bank-vs-invoice matching
// - All 5 deterministic anomaly detectors
// - KPI calculation, filtering, search, and column sorting

import { excelSerialToIsoDate } from '../sheet-ooxml.js'

export const SERVICE_6PCT_KEYWORDS = [
  '咨询',
  '技术服务',
  '云服务',
  '餐饮',
  '物业',
  '宽带',
  '快递',
]

// ---- Integer Fen Arithmetic -----------------------------------------------------------------------------

function normalizeFullwidthAsciiNumeric(str) {
  return String(str)
    .replace(/[\uFF10-\uFF19]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0))
    .replace(/\uFF25/g, 'E')
    .replace(/\uFF45/g, 'e')
}

function expandScientificDecimal(str) {
  const sciMatch = str.match(/^(\d+(?:\.\d+)?)[eE]([+-]?\d+)$/)
  if (!sciMatch) return str
  const mantissa = sciMatch[1]
  const exp = Number.parseInt(sciMatch[2], 10)
  if (!Number.isFinite(exp)) return ''

  const dotIdx = mantissa.indexOf('.')
  const intPart = dotIdx === -1 ? mantissa : mantissa.slice(0, dotIdx)
  const fracPart = dotIdx === -1 ? '' : mantissa.slice(dotIdx + 1)
  const digits = intPart + fracPart
  if (/^0+$/.test(digits)) return '0'

  const dotPos = intPart.length + exp
  if (dotPos <= -3) return '0'
  if (dotPos > 16) return ''

  if (dotPos <= 0) {
    return `0.${'0'.repeat(-dotPos)}${digits}`
  }
  if (dotPos >= digits.length) {
    return `${digits}${'0'.repeat(dotPos - digits.length)}`
  }
  return `${digits.slice(0, dotPos)}.${digits.slice(dotPos)}`
}

/**
 * Parse a Yuan currency amount into integer fen (1 Yuan = 100 fen).
 * Uses decimal string splitting + half-up rounding at the 3rd fractional digit
 * so IEEE-754 float multiplication drift never occurs.
 */
export function parseYuanToFen(raw) {
  if (raw === null || raw === undefined) return null
  let str
  if (typeof raw === 'number') {
    if (!Number.isFinite(raw)) return null
    str = String(raw)
  } else {
    str = String(raw).trim()
  }
  if (!str) return null

  let negative = false
  // Normalize fullwidth digits, E/e, minus, plus, decimal & currency tokens (Chinese bank CSV exports)
  str = normalizeFullwidthAsciiNumeric(str)
    .replace(/[\uFF0D\u2212\u2013\u2014]/g, '-')
    .replace(/\uFF0B/g, '+')
    .replace(/\uFF0E/g, '.')
    .replace(/RMB|CNY|元|[¥￥,，\s\u00A0\u3000]/gi, '')
    .trim()

  if (!str) return null
  if (str.startsWith('-')) {
    negative = true
    str = str.slice(1).trim()
  } else if (str.startsWith('+') ) {
    str = str.slice(1).trim()
  }

  // Support ASCII & fullwidth parenthesized accounting negatives e.g. "(1,280.00)", "（１,２３４.５６）", "-(1,234.56)"
  let hadParens = false
  if (
    (str.startsWith('(') || str.startsWith('（')) &&
    (str.endsWith(')') || str.endsWith('）'))
  ) {
    hadParens = true
    negative = true
    str = str.slice(1, -1).trim()
  }

  if (!str) return null
  if (hadParens) {
    if (str.startsWith('-')) {
      negative = !negative
      str = str.slice(1).trim()
    } else if (str.startsWith('+') ) {
      str = str.slice(1).trim()
    }
  }

  str = expandScientificDecimal(str)
  if (!/^\d+(?:\.\d+)?$/.test(str)) return null

  const dotIdx = str.indexOf('.')
  const intPart = dotIdx === -1 ? str : str.slice(0, dotIdx)
  const fracPart = dotIdx === -1 ? '' : str.slice(dotIdx + 1)

  const intVal = Number.parseInt(intPart, 10)
  if (!Number.isSafeInteger(intVal)) return null

  const padded = (fracPart + '000').slice(0, 3)
  let twoDigits = Number.parseInt(padded.slice(0, 2), 10)
  const thirdDigit = Number.parseInt(padded[2], 10)
  let carry = 0
  if (thirdDigit >= 5) {
    twoDigits += 1
    if (twoDigits >= 100) {
      twoDigits -= 100
      carry = 1
    }
  }

  const absFen = (intVal + carry) * 100 + twoDigits
  if (!Number.isSafeInteger(absFen)) return null
  if (absFen === 0) return 0
  return negative ? -absFen : absFen
}

function formatGroupedInteger(n) {
  const s = String(n)
  let out = ''
  for (let i = 0; i < s.length; i++) {
    if (i > 0 && (s.length - i) % 3 === 0) out += ','
    out += s[i]
  }
  return out
}

/**
 * Format integer fen into display Yuan string (e.g. "¥156,191.30", "-¥3,240.00", "+¥1,280.00").
 */
export function formatFenToYuan(fen, opts = {}) {
  const signed = opts.signed === true
  const currency = opts.currency !== false
  const safeFen = typeof fen === 'number' && Number.isFinite(fen) ? Math.round(fen) : 0
  const prefixCurrency = currency ? '¥' : ''

  if (safeFen === 0) {
    return `${prefixCurrency}0.00`
  }

  const isNeg = safeFen < 0
  const abs = Math.abs(safeFen)
  const yuan = Math.trunc(abs / 100)
  const rem = abs % 100
  const formatted = `${formatGroupedInteger(yuan)}.${String(rem).padStart(2, '0')}`

  if (isNeg) {
    return `-${prefixCurrency}${formatted}`
  }
  return `${signed ? '+' : ''}${prefixCurrency}${formatted}`
}

// ---- Bilingual Header Mapping & Normalization -----------------------------------------------------------

export function normalizeDateString(raw) {
  if (raw === null || raw === undefined) return ''
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 20_000 && raw < 100_000) {
    return excelSerialToIsoDate(raw)
  }
  const str = normalizeFullwidthAsciiNumeric(String(raw))
    .replace(/[\uFF0D\u2212]/g, '-')
    .replace(/\uFF0F/g, '/')
    .replace(/\uFF0E/g, '.')
    .trim()
  if (!str) return ''

  if (/^\d{5}(?:\.\d+)?$/.test(str)) {
    const serial = Number(str)
    if (serial > 20_000 && serial < 100_000) {
      return excelSerialToIsoDate(serial)
    }
  }

  const isoMatch = str.match(/^(\d{4})[-/.年](\d{1,2})[-/.月](\d{1,2})日?/)
  if (isoMatch) {
    const y = isoMatch[1]
    const m = isoMatch[2].padStart(2, '0')
    const d = isoMatch[3].padStart(2, '0')
    return `${y}-${m}-${d}`
  }

  const compactMatch = str.match(/^(\d{4})(\d{2})(\d{2})$/)
  if (compactMatch) {
    return `${compactMatch[1]}-${compactMatch[2]}-${compactMatch[3]}`
  }

  return str
}

export function parseTaxRateBps(raw) {
  if (raw === null || raw === undefined) return null
  const str = String(raw).trim()
  if (!str) return null
  const hasPct = str.includes('%')
  const cleaned = str.replace(/[%\s]/g, '')
  const num = Number(cleaned)
  if (!Number.isFinite(num) || num < 0) return null
  if (hasPct) {
    return Math.round(num * 100)
  }
  // Bare numbers: a value strictly below 1 is an Excel fraction (0.06 -> 6%, 0.015 -> 1.5%);
  // a value of 1 or more is already expressed in percent points (1 -> 1% small-scale rate, 13 -> 13%).
  if (num > 0 && num < 1) {
    return Math.round(num * 10_000)
  }
  return Math.round(num * 100)
}

/**
 * Format basis points as a clean percent label: 600 -> "6%", 150 -> "1.5%", 100 -> "1%".
 */
export function formatTaxRateBps(bps) {
  if (typeof bps !== 'number' || !Number.isFinite(bps)) return ''
  return `${Number((bps / 100).toFixed(2))}%`
}

export function normalizeInvoiceNo(raw) {
  const s = String(raw ?? '').trim()
  if (!s) return null
  if (/^(无|缺失|未开票|无票|暂无|none|null|n\/a|-|--)$/i.test(s)) {
    return null
  }
  return s
}

export function normalizeCounterpartyKey(name) {
  return String(name ?? '')
    .trim()
    .toLowerCase()
    .replace(/[\s()（）·\-_.，,]/g, '')
}

export function parseIsoDateUtcMs(dateStr) {
  const m = String(dateStr ?? '').match(/^(\d{4})-(\d{2})-(\d{2})$/)
  if (!m) return null
  const y = Number(m[1])
  const month = Number(m[2])
  const day = Number(m[3])
  if (month < 1 || month > 12 || day < 1 || day > 31) return null
  const ms = Date.UTC(y, month - 1, day)
  if (!Number.isFinite(ms)) return null
  const d = new Date(ms)
  if (d.getUTCFullYear() !== y || d.getUTCMonth() !== month - 1 || d.getUTCDate() !== day) {
    return null
  }
  return ms
}

export function daysBetweenIsoDates(a, b) {
  const msA = parseIsoDateUtcMs(a)
  const msB = parseIsoDateUtcMs(b)
  if (msA === null || msB === null) return null
  return Math.round(Math.abs(msA - msB) / 86_400_000)
}

