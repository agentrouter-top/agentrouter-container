// Pure deterministic financial reconciliation engine:
// - Integer fen arithmetic (zero IEEE-754 float drift)
// - Bilingual header auto-mapper + generic tabular fallback
// - 3-pass cross-sheet bank-vs-invoice matching
// - All 5 deterministic anomaly detectors
// - KPI calculation, filtering, search, and column sorting

import { excelSerialToIsoDate } from './sheet-ooxml.js'

export const SKIP_INGESTION_SHEET_NAMES = new Set([
  '对账汇总',
  '对账差异清单',
  'summary',
  'discrepancies',
])

const SERVICE_6PCT_KEYWORDS = [
  '咨询',
  '技术服务',
  '云服务',
  '餐饮',
  '物业',
  '宽带',
  '快递',
]

// ---- Integer Fen Arithmetic -----------------------------------------------------------------------------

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
  // Support parenthesized accounting negatives e.g. "(1,280.00)" or "(¥1,280.00)"
  if (str.startsWith('(') && str.endsWith(')')) {
    negative = true
    str = str.slice(1, -1).trim()
  }

  str = str
    .replace(/RMB|CNY|元|[¥￥,\s\u00A0]/gi, '')
    .trim()

  if (!str) return null
  if (str.startsWith('-')) {
    negative = !negative
    str = str.slice(1).trim()
  } else if (str.startsWith('+')) {
    str = str.slice(1).trim()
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

function normalizeHeaderToken(header) {
  return String(header ?? '')
    .trim()
    .toLowerCase()
    .replace(/[\s_\-./\\()（）[\]【】{}<>:：·,，]/g, '')
}

const HEADER_ALIAS_GROUPS = [
  ['rowId', ['单号', '流水号', '业务流水号', '交易流水号', '报销单号', '编号', 'id', 'rowid', 'txid']],
  ['date', ['交易日期', '记账日期', '报销日期', '开票日期', '付款日期', '日期', 'date', 'txdate', 'postingdate']],
  ['counterparty', ['对方户名', '商户', '商户名称', '收款方', '供应商', '报销人', '员工', 'vendor', 'merchant', 'counterparty', 'payee', 'employee']],
  ['summary', ['摘要', '说明', '费用说明', '用途', '备注', 'description', 'memo', 'summary', 'remark']],
  ['category', ['费用类型', '科目', '费用科目', '类别', '费用类别', 'category', 'account']],
  ['outflow', ['借方', '借方发生额', '支出', '支出金额', '付款', '付款金额', '报销金额', '含税金额', '价税合计', '金额', 'debit', 'outflow', 'amount', 'total']],
  ['inflow', ['贷方', '贷方发生额', '收入', '收入金额', '收款', 'credit', 'inflow']],
  ['exclTaxFen', ['不含税金额', '未税金额', 'amountexcltax', 'netamount']],
  ['taxFen', ['税额', '增值税额', 'tax', 'taxamount']],
  ['taxRateBps', ['税率', 'taxrate', 'vatrate']],
  ['invoiceNo', ['发票号码', '发票号', '票据号', '凭证号', 'invoiceno', 'invoiceid', 'voucherno']],
  ['matchedRef', ['关联流水号', '匹配单号', '对账单号', '关联单号', 'ref', 'matchedref']],
]

const NORMALIZED_ALIAS_LOOKUP = (() => {
  const map = new Map()
  for (const [field, aliases] of HEADER_ALIAS_GROUPS) {
    for (const alias of aliases) {
      map.set(normalizeHeaderToken(alias), field)
    }
  }
  return map
})()

export function mapHeaderColumns(headers) {
  const rawHeaders = Array.isArray(headers) ? headers.map((h) => String(h ?? '').trim()) : []
  const fieldToIndex = {}
  const unmappedHeaders = []

  for (let idx = 0; idx < rawHeaders.length; idx++) {
    const raw = rawHeaders[idx]
    const token = normalizeHeaderToken(raw)
    if (!token) continue
    const mappedField = NORMALIZED_ALIAS_LOOKUP.get(token)
    if (mappedField && !(mappedField in fieldToIndex)) {
      fieldToIndex[mappedField] = idx
    } else if (!mappedField) {
      unmappedHeaders.push({ header: raw, index: idx })
    }
  }

  return { rawHeaders, fieldToIndex, unmappedHeaders }
}

export function shouldSkipSheetName(sheetName) {
  const clean = String(sheetName ?? '').trim().toLowerCase()
  return SKIP_INGESTION_SHEET_NAMES.has(clean)
}

export function classifySheetKind(sheetName, fileName = '', headers = []) {
  const nameHint = `${sheetName ?? ''} ${fileName ?? ''}`.toLowerCase()
  if (shouldSkipSheetName(sheetName)) return 'discrepancy'

  const headerTokens = headers.map(normalizeHeaderToken)
  const hasBankName = /银行|流水|bank|statement|treasury/.test(nameHint)
  const hasInvoiceName = /报销|发票|台账|invoice|reimburse|expense/.test(nameHint)

  if (hasBankName && !hasInvoiceName) return 'bank'
  if (hasInvoiceName && !hasBankName) return 'invoice'

  const hasInvoiceCols = headerTokens.some((t) =>
    ['发票号码', '发票号', '报销单号', '不含税金额', '未税金额', '税额', '税率', 'invoiceno', 'invoiceid'].includes(t),
  )
  const hasBankCols = headerTokens.some((t) =>
    ['流水号', '业务流水号', '交易流水号', '对方户名', '借方', '借方发生额', '支出金额'].includes(t),
  )

  if (hasInvoiceCols && !hasBankCols) return 'invoice'
  if (hasBankCols && !hasInvoiceCols) return 'bank'
  if (hasInvoiceCols) return 'invoice'
  if (hasBankCols) return 'bank'
  return 'generic'
}

export function normalizeDateString(raw) {
  if (raw === null || raw === undefined) return ''
  if (typeof raw === 'number' && Number.isFinite(raw) && raw > 20_000 && raw < 100_000) {
    return excelSerialToIsoDate(raw)
  }
  const str = String(raw).trim()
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

function normalizeInvoiceNo(raw) {
  const s = String(raw ?? '').trim()
  if (!s) return null
  if (/^(无|缺失|未开票|无票|暂无|none|null|n\/a|-|--)$/i.test(s)) {
    return null
  }
  return s
}

function normalizeCounterpartyKey(name) {
  return String(name ?? '')
    .trim()
    .toLowerCase()
    .replace(/[\s()（）·\-_.，,]/g, '')
}

function parseIsoDateUtcMs(dateStr) {
  const m = String(dateStr ?? '').match(/^(\d{4})-(\d{2})-(\d{2})$/)
  if (!m) return null
  const ms = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]))
  return Number.isFinite(ms) ? ms : null
}

function daysBetweenIsoDates(a, b) {
  const msA = parseIsoDateUtcMs(a)
  const msB = parseIsoDateUtcMs(b)
  if (msA === null || msB === null) return null
  return Math.round(Math.abs(msA - msB) / 86_400_000)
}

// ---- Sheet Row Normalization ----------------------------------------------------------------------------

export function normalizeSheetRows(source) {
  const rows2d = Array.isArray(source?.rows) ? source.rows : []
  if (rows2d.length < 2) {
    return {
      sheetKind: source?.sheetKindHint ?? classifySheetKind(source?.sheetName, source?.fileName, rows2d[0] ?? []),
      rawHeaders: Array.isArray(rows2d[0]) ? rows2d[0].map((c) => String(c ?? '').trim()) : [],
      rows: [],
    }
  }

  const headerRow = rows2d[0].map((c) => String(c ?? '').trim())
  const { rawHeaders, fieldToIndex } = mapHeaderColumns(headerRow)
  const sheetKind = source?.sheetKindHint ?? classifySheetKind(source?.sheetName, source?.fileName, rawHeaders)
  const sheetId =
    sheetKind === 'bank'
      ? 'bank'
      : sheetKind === 'invoice'
        ? 'invoice'
        : String(source?.fileId || source?.sheetName || 'generic')
  const sheetName =
    String(source?.sheetName || '').trim() ||
    (sheetKind === 'bank'
      ? '银行流水明细'
      : sheetKind === 'invoice'
        ? '报销与发票台账'
        : '数据明细')
  const sourceFileId = String(source?.fileId ?? '')
  const sourceSpaceScope = source?.spaceScope ?? 'project'

  const fallbackPrefix =
    source?.rowIdPrefix ||
    (sheetKind === 'bank'
      ? 'BNK'
      : sheetKind === 'invoice'
        ? 'INV'
        : Number.isInteger(source?.sheetIndex) && source.sheetIndex > 1
          ? `S${source.sheetIndex}`
          : 'ROW')

  const getCell = (row, field) => {
    const idx = fieldToIndex[field]
    return idx === undefined ? '' : String(row[idx] ?? '').trim()
  }

  const normalized = []
  for (let i = 1; i < rows2d.length; i++) {
    const row = Array.isArray(rows2d[i]) ? rows2d[i] : []
    const isBlankRow = row.every((c) => String(c ?? '').trim() === '')
    if (isBlankRow) continue

    const rowIndex = normalized.length + 1
    const rawRowId = getCell(row, 'rowId')
    const rowId = rawRowId || `${fallbackPrefix}-${String(rowIndex).padStart(3, '0')}`
    const date = normalizeDateString(getCell(row, 'date'))
    const counterparty = getCell(row, 'counterparty')
    const summary = getCell(row, 'summary')
    const category = getCell(row, 'category')

    const outflowFen = parseYuanToFen(getCell(row, 'outflow'))
    const inflowFen = parseYuanToFen(getCell(row, 'inflow'))

    let direction = 'outflow'
    let amountFen = 0
    if (outflowFen !== null && outflowFen !== 0) {
      direction = outflowFen < 0 ? 'inflow' : 'outflow'
      amountFen = Math.abs(outflowFen)
    } else if (inflowFen !== null && inflowFen !== 0) {
      direction = 'inflow'
      amountFen = Math.abs(inflowFen)
    } else if (outflowFen !== null) {
      amountFen = outflowFen
    }

    const exclTaxFen = parseYuanToFen(getCell(row, 'exclTaxFen'))
    const taxFen = parseYuanToFen(getCell(row, 'taxFen'))
    const taxRateBps = parseTaxRateBps(getCell(row, 'taxRateBps'))
    const rawInvoiceCell = getCell(row, 'invoiceNo')
    const hasInvoiceCol = 'invoiceNo' in fieldToIndex
    const invoiceNo = normalizeInvoiceNo(rawInvoiceCell)
    const matchedRef = getCell(row, 'matchedRef') || null

    const rawCells = {}
    for (let c = 0; c < rawHeaders.length; c++) {
      const h = rawHeaders[c]
      if (!h) continue
      rawCells[h] = String(row[c] ?? '').trim()
    }

    normalized.push({
      // Unique across multi-file / multi-sheet uploads: fallback ids (BNK-001...) restart in every file.
      rowKey: `${sheetId}:${sourceFileId}:${sheetName}:${rowIndex}`,
      sourceFileId,
      sourceSpaceScope,
      sheetId,
      sheetName,
      rowIndex,
      rowId,
      date,
      counterparty,
      summary,
      category,
      direction,
      amountFen,
      exclTaxFen,
      taxFen,
      taxRateBps,
      invoiceNo,
      hasInvoiceColumn: hasInvoiceCol,
      matchedRef,
      rawCells,
      reconcileStatus: 'unreconciled',
      matchedPartnerId: null,
      varianceFen: 0,
      anomalies: [],
    })
  }

  return { sheetKind, rawHeaders, rows: normalized }
}

// ---- Cross-Sheet Reconciliation & 5 Deterministic Anomaly Detectors -------------------------------------

function inferMajorityPeriodMonth(rows) {
  const counts = new Map()
  for (const r of rows) {
    const m = String(r.date ?? '').match(/^(\d{4}-\d{2})/)
    if (!m) continue
    counts.set(m[1], (counts.get(m[1]) ?? 0) + 1)
  }
  let best = null
  let bestCount = 0
  for (const [ym, count] of counts.entries()) {
    if (count > bestCount) {
      best = ym
      bestCount = count
    }
  }
  return best
}

function pushAnomaly(row, anomaly) {
  if (!row.anomalies.some((a) => a.type === anomaly.type && a.reason === anomaly.reason)) {
    row.anomalies.push(anomaly)
  }
}

function detectRowTaxMismatch(row) {
  if (row.exclTaxFen !== null && row.taxFen !== null) {
    if (Math.abs(row.exclTaxFen + row.taxFen - row.amountFen) > 1) {
      return {
        type: 'tax_mismatch',
        severity: 'high',
        label: '税率/税额异常',
        reason: `不含税(${formatFenToYuan(row.exclTaxFen)}) + 税额(${formatFenToYuan(row.taxFen)}) 与含税金额(${formatFenToYuan(row.amountFen)}) 不一致`,
      }
    }
    if (row.taxRateBps !== null) {
      const expectedTax = Math.round((row.exclTaxFen * row.taxRateBps) / 10_000)
      if (Math.abs(expectedTax - row.taxFen) > 2) {
        return {
          type: 'tax_mismatch',
          severity: 'high',
          label: '税率/税额异常',
          reason: `按税率 ${formatTaxRateBps(row.taxRateBps)} 计算应为 ${formatFenToYuan(expectedTax)}，实际申报税额 ${formatFenToYuan(row.taxFen)}`,
        }
      }
    }
  }

  if (row.taxRateBps === 1300) {
    const text = `${row.category ?? ''} ${row.summary ?? ''} ${row.counterparty ?? ''}`
    if (SERVICE_6PCT_KEYWORDS.some((kw) => text.includes(kw))) {
      return {
        type: 'tax_mismatch',
        severity: 'high',
        label: '税率/税额异常',
        reason: '现代服务业应税率通常为 6%，当前按 13% 申报',
      }
    }
  }

  return null
}

function isLargeRoundAmount(amountFen) {
  return amountFen >= 1_000_000 && amountFen % 100_000 === 0
}

function detectCutoffOrThreshold(row, majorityPeriod, pairedPartnerDate) {
  const reasons = []
  const rowMonth = String(row.date ?? '').slice(0, 7)
  if (majorityPeriod && /^\d{4}-\d{2}$/.test(rowMonth) && rowMonth !== majorityPeriod) {
    reasons.push(`交易日期 ${row.date} 跨出本期 ${majorityPeriod}`)
  }
  if (pairedPartnerDate) {
    const diffDays = daysBetweenIsoDates(row.date, pairedPartnerDate)
    if (diffDays !== null && diffDays > 5) {
      reasons.push(`流水与票据日期间隔 ${diffDays} 天（超过 5 天截止窗口）`)
    }
  }
  if (isLargeRoundAmount(row.amountFen)) {
    reasons.push(`大额整笔支出 ${formatFenToYuan(row.amountFen)}（≥ ¥10,000 且为整千元）`)
  }
  if (reasons.length === 0) return null
  return {
    type: 'cutoff_or_threshold',
    severity: 'medium',
    label: '跨期或大额整笔风险',
    reason: reasons.join('；'),
  }
}

function normalizeInvoiceCompareKey(invoiceNo) {
  return String(invoiceNo ?? '')
    .trim()
    .replace(/\s+/g, '')
    .toUpperCase()
}

function detectDuplicateInvoiceRows(rows) {
  const byInvoiceNo = new Map()
  const bySignature = new Map()

  for (const row of rows) {
    if (row.invoiceNo) {
      const normKey = normalizeInvoiceCompareKey(row.invoiceNo)
      const list = byInvoiceNo.get(normKey) ?? []
      list.push(row)
      byInvoiceNo.set(normKey, list)
    } else {
      const sig = `${normalizeCounterpartyKey(row.counterparty)}|${row.date}|${row.amountFen}`
      const list = bySignature.get(sig) ?? []
      list.push(row)
      bySignature.set(sig, list)
    }
  }

  const duplicateGroups = []
  for (const [normKey, group] of byInvoiceNo.entries()) {
    if (group.length >= 2) {
      const displayNo = String(group[0]?.invoiceNo ?? normKey).trim()
      duplicateGroups.push({
        key: `inv:${normKey}`,
        reason: `发票号码 ${displayNo} 出现 ${group.length} 次重复报销`,
        rows: group,
      })
    }
  }
  for (const [sig, group] of bySignature.entries()) {
    if (group.length >= 2 && group[0].counterparty && group[0].amountFen > 0) {
      duplicateGroups.push({
        key: `sig:${sig}`,
        reason: `${group[0].counterparty} 同日同金额 (${formatFenToYuan(group[0].amountFen)}) 重复提交 ${group.length} 次`,
        rows: group,
      })
    }
  }
  return duplicateGroups
}

export function reconcileLedgers({ bankRows = [], invoiceRows = [], genericRows = [] }) {
  const bankMatched = new Set()
  const invoiceMatched = new Set()
  const pairs = [] // { bank, invoice }

  // rowId -> list: rowIds are only unique per source file, so never let one overwrite another.
  const indexById = (rows) => {
    const map = new Map()
    for (const r of rows) {
      const list = map.get(r.rowId)
      if (list) list.push(r)
      else map.set(r.rowId, [r])
    }
    return map
  }
  const bankById = indexById(bankRows)
  const invoiceById = indexById(invoiceRows)
  // Only money leaving the account can be vouched by an invoice; inflows (refunds) never match.
  const isOutflowBank = (bank) => bank.direction === 'outflow'

  // Pass 1: Explicit matchedRef
  for (const inv of invoiceRows) {
    if (invoiceMatched.has(inv.rowKey) || !inv.matchedRef) continue
    const bank = (bankById.get(inv.matchedRef) ?? []).find(
      (b) => !bankMatched.has(b.rowKey) && isOutflowBank(b),
    )
    if (bank) {
      bankMatched.add(bank.rowKey)
      invoiceMatched.add(inv.rowKey)
      pairs.push({ bank, invoice: inv })
    }
  }
  for (const bank of bankRows) {
    if (bankMatched.has(bank.rowKey) || !bank.matchedRef || !isOutflowBank(bank)) continue
    const inv = (invoiceById.get(bank.matchedRef) ?? []).find((i) => !invoiceMatched.has(i.rowKey))
    if (inv) {
      bankMatched.add(bank.rowKey)
      invoiceMatched.add(inv.rowKey)
      pairs.push({ bank, invoice: inv })
    }
  }

  // Index invoices by normalized counterparty once (passes 2/3 are O(bank x same-counterparty invoices)).
  const invoicesByCp = new Map()
  invoiceRows.forEach((inv, ii) => {
    const key = normalizeCounterpartyKey(inv.counterparty)
    if (!key) return
    const list = invoicesByCp.get(key)
    if (list) list.push({ inv, ii })
    else invoicesByCp.set(key, [{ inv, ii }])
  })

  // Pass 2: Exact counterparty + exact amountFen + date within +-5 days (globally ranked by date distance)
  const pass2Candidates = []
  for (let bi = 0; bi < bankRows.length; bi++) {
    const bank = bankRows[bi]
    if (bankMatched.has(bank.rowKey) || !isOutflowBank(bank)) continue
    const bankCp = normalizeCounterpartyKey(bank.counterparty)
    if (!bankCp) continue
    for (const { inv, ii } of invoicesByCp.get(bankCp) ?? []) {
      if (invoiceMatched.has(inv.rowKey)) continue
      if (inv.amountFen !== bank.amountFen) continue
      const diffDays = daysBetweenIsoDates(bank.date, inv.date)
      if (diffDays !== null && diffDays > 5) continue
      pass2Candidates.push({
        bank,
        inv,
        scoreDays: diffDays ?? 999,
        bankIdx: bi,
        invIdx: ii,
      })
    }
  }
  pass2Candidates.sort(
    (a, b) =>
      a.scoreDays - b.scoreDays ||
      a.bankIdx - b.bankIdx ||
      a.invIdx - b.invIdx,
  )
  for (const cand of pass2Candidates) {
    if (bankMatched.has(cand.bank.rowKey) || invoiceMatched.has(cand.inv.rowKey)) continue
    bankMatched.add(cand.bank.rowKey)
    invoiceMatched.add(cand.inv.rowKey)
    pairs.push({ bank: cand.bank, invoice: cand.inv })
  }

  // Pass 3: Counterparty + date within +-5 days (globally ranked by amount diff then date distance)
  const pass3Candidates = []
  for (let bi = 0; bi < bankRows.length; bi++) {
    const bank = bankRows[bi]
    if (bankMatched.has(bank.rowKey) || !isOutflowBank(bank)) continue
    const bankCp = normalizeCounterpartyKey(bank.counterparty)
    if (!bankCp) continue
    for (const { inv, ii } of invoicesByCp.get(bankCp) ?? []) {
      if (invoiceMatched.has(inv.rowKey)) continue
      const diffDays = daysBetweenIsoDates(bank.date, inv.date)
      if (diffDays !== null && diffDays > 5) continue
      pass3Candidates.push({
        bank,
        inv,
        amountDiff: Math.abs(bank.amountFen - inv.amountFen),
        scoreDays: diffDays ?? 999,
        bankIdx: bi,
        invIdx: ii,
      })
    }
  }
  pass3Candidates.sort(
    (a, b) =>
      a.amountDiff - b.amountDiff ||
      a.scoreDays - b.scoreDays ||
      a.bankIdx - b.bankIdx ||
      a.invIdx - b.invIdx,
  )
  for (const cand of pass3Candidates) {
    if (bankMatched.has(cand.bank.rowKey) || invoiceMatched.has(cand.inv.rowKey)) continue
    bankMatched.add(cand.bank.rowKey)
    invoiceMatched.add(cand.inv.rowKey)
    pairs.push({ bank: cand.bank, invoice: cand.inv })
  }

  const allLedgerRows = [...bankRows, ...invoiceRows, ...genericRows]
  const majorityPeriod = inferMajorityPeriodMonth(allLedgerRows)
  const discrepancies = []
  const pairByRowKey = new Map()

  for (const pair of pairs) {
    pair.bank.matchedPartnerId = pair.invoice.rowId
    pair.invoice.matchedPartnerId = pair.bank.rowId
    pairByRowKey.set(pair.bank.rowKey, pair.invoice)
    pairByRowKey.set(pair.invoice.rowKey, pair.bank)

    const diffFen = pair.bank.amountFen - pair.invoice.amountFen
    pair.bank.varianceFen = diffFen
    pair.invoice.varianceFen = -diffFen
  }

  // 1. Duplicate detector (across invoiceRows and genericRows)
  const invDuplicates = detectDuplicateInvoiceRows(invoiceRows)
  const genericDuplicates = detectDuplicateInvoiceRows(genericRows)
  const duplicateRowKeys = new Set()

  for (const group of [...invDuplicates, ...genericDuplicates]) {
    // Keep the paired/first row linked, mark all rows in group with duplicate anomaly
    const sorted = [...group.rows].sort((a, b) => {
      const aMatched = pairByRowKey.has(a.rowKey) ? 0 : 1
      const bMatched = pairByRowKey.has(b.rowKey) ? 0 : 1
      return aMatched - bMatched || a.rowIndex - b.rowIndex
    })
    const primary = sorted[0]
    const extraRows = sorted.slice(1)

    for (const r of sorted) {
      duplicateRowKeys.add(r.rowKey)
      pushAnomaly(r, {
        type: 'duplicate',
        severity: 'high',
        label: '重复报销/重复发票',
        reason: group.reason,
      })
    }
    const partnerBank = pairByRowKey.get(primary.rowKey)
    if (partnerBank) {
      duplicateRowKeys.add(partnerBank.rowKey)
      pushAnomaly(partnerBank, {
        type: 'duplicate',
        severity: 'high',
        label: '重复报销/重复发票',
        reason: group.reason,
      })
    }

    for (const dup of extraRows) {
      if (!pairByRowKey.has(dup.rowKey)) {
        dup.varianceFen = -dup.amountFen
      }
    }

    const totalExtraFen = extraRows.reduce((acc, r) => acc + r.amountFen, 0)
    const primaryTarget = extraRows[0] ?? primary
    discrepancies.push({
      id: `DISC-DUP-${primaryTarget.rowId}`,
      rowKey: primaryTarget.rowKey,
      sourceFileId: primaryTarget.sourceFileId,
      sourceSpaceScope: primaryTarget.sourceSpaceScope,
      sheetName: primaryTarget.sheetName,
      rowId: extraRows.map((r) => r.rowId).join(' / ') || primary.rowId,
      partnerRowId: primary.rowId,
      date: primaryTarget.date,
      counterparty: primaryTarget.counterparty,
      type: 'duplicate',
      severity: 'high',
      label: '重复报销/重复发票',
      reason: group.reason,
      bankFen: partnerBank ? partnerBank.amountFen : 0,
      invoiceFen: primary.amountFen + totalExtraFen,
      varianceFen: -totalExtraFen,
    })
  }

  // 2. Tax mismatch, amount diff, missing voucher, cutoff_or_threshold on paired rows
  for (const pair of pairs) {
    const { bank, invoice } = pair
    const diffFen = bank.amountFen - invoice.amountFen

    if (diffFen !== 0) {
      const anomaly = {
        type: 'amount_diff',
        severity: 'high',
        label: '流水与发票金额差额',
        reason: `银行实付 ${formatFenToYuan(bank.amountFen)}，报销发票 ${formatFenToYuan(invoice.amountFen)}，差额 ${formatFenToYuan(diffFen, { signed: true })}`,
      }
      pushAnomaly(bank, anomaly)
      pushAnomaly(invoice, anomaly)
      discrepancies.push({
        id: `DISC-DIFF-${bank.rowId}`,
        rowKey: bank.rowKey,
        sourceFileId: bank.sourceFileId,
        sourceSpaceScope: bank.sourceSpaceScope,
        sheetName: bank.sheetName,
        rowId: bank.rowId,
        partnerRowId: invoice.rowId,
        date: bank.date || invoice.date,
        counterparty: bank.counterparty || invoice.counterparty,
        type: 'amount_diff',
        severity: 'high',
        label: anomaly.label,
        reason: anomaly.reason,
        bankFen: bank.amountFen,
        invoiceFen: invoice.amountFen,
        varianceFen: diffFen,
      })
    }

    const taxAnom = detectRowTaxMismatch(invoice) ?? detectRowTaxMismatch(bank)
    if (taxAnom) {
      pushAnomaly(invoice, taxAnom)
      pushAnomaly(bank, taxAnom)
      discrepancies.push({
        id: `DISC-TAX-${invoice.rowId}`,
        rowKey: invoice.rowKey,
        sourceFileId: invoice.sourceFileId,
        sourceSpaceScope: invoice.sourceSpaceScope,
        sheetName: invoice.sheetName,
        rowId: invoice.rowId,
        partnerRowId: bank.rowId,
        date: invoice.date || bank.date,
        counterparty: invoice.counterparty || bank.counterparty,
        type: 'tax_mismatch',
        severity: 'high',
        label: taxAnom.label,
        reason: taxAnom.reason,
        bankFen: bank.amountFen,
        invoiceFen: invoice.amountFen,
        varianceFen: diffFen,
      })
    }

    const bankCutoff = detectCutoffOrThreshold(bank, majorityPeriod, invoice.date)
    const invCutoff = detectCutoffOrThreshold(invoice, majorityPeriod, bank.date)
    const cutoffAnom = bankCutoff ?? invCutoff
    if (cutoffAnom) {
      pushAnomaly(bank, cutoffAnom)
      pushAnomaly(invoice, cutoffAnom)
      discrepancies.push({
        id: `DISC-CUT-${bank.rowId}`,
        rowKey: bank.rowKey,
        sourceFileId: bank.sourceFileId,
        sourceSpaceScope: bank.sourceSpaceScope,
        sheetName: bank.sheetName,
        rowId: bank.rowId,
        partnerRowId: invoice.rowId,
        date: bank.date || invoice.date,
        counterparty: bank.counterparty || invoice.counterparty,
        type: 'cutoff_or_threshold',
        severity: 'medium',
        label: cutoffAnom.label,
        reason: cutoffAnom.reason,
        bankFen: bank.amountFen,
        invoiceFen: invoice.amountFen,
        varianceFen: diffFen,
      })
    }

    if (invoice.hasInvoiceColumn && !invoice.invoiceNo) {
      const mvAnom = {
        type: 'missing_voucher',
        severity: 'high',
        label: '无票支出/缺失凭证',
        reason: `报销单 ${invoice.rowId} 缺少有效发票号码`,
      }
      pushAnomaly(invoice, mvAnom)
      pushAnomaly(bank, mvAnom)
      discrepancies.push({
        id: `DISC-MV-${invoice.rowId}`,
        rowKey: invoice.rowKey,
        sourceFileId: invoice.sourceFileId,
        sourceSpaceScope: invoice.sourceSpaceScope,
        sheetName: invoice.sheetName,
        rowId: invoice.rowId,
        partnerRowId: bank.rowId,
        date: invoice.date || bank.date,
        counterparty: invoice.counterparty || bank.counterparty,
        type: 'missing_voucher',
        severity: 'high',
        label: mvAnom.label,
        reason: mvAnom.reason,
        bankFen: bank.amountFen,
        invoiceFen: invoice.amountFen,
        varianceFen: diffFen,
      })
    }

    if (bank.anomalies.length === 0 && invoice.anomalies.length === 0 && diffFen === 0) {
      bank.reconcileStatus = 'reconciled'
      invoice.reconcileStatus = 'reconciled'
    } else {
      bank.reconcileStatus = 'anomaly'
      invoice.reconcileStatus = 'anomaly'
    }
  }

  // 3. Unmatched bank outflow rows -> missing_voucher
  for (const bank of bankRows) {
    if (bankMatched.has(bank.rowKey)) continue
    bank.varianceFen = bank.amountFen
    if (bank.direction === 'outflow' && bank.amountFen > 0) {
      const mvAnom = {
        type: 'missing_voucher',
        severity: 'high',
        label: '无票支出/缺失凭证',
        reason: `银行支出 ${formatFenToYuan(bank.amountFen)} 未找到对应报销或发票记录`,
      }
      pushAnomaly(bank, mvAnom)
      const cutoff = detectCutoffOrThreshold(bank, majorityPeriod, null)
      if (cutoff) pushAnomaly(bank, cutoff)
      bank.reconcileStatus = 'anomaly'

      discrepancies.push({
        id: `DISC-MV-${bank.rowId}`,
        rowKey: bank.rowKey,
        sourceFileId: bank.sourceFileId,
        sourceSpaceScope: bank.sourceSpaceScope,
        sheetName: bank.sheetName,
        rowId: bank.rowId,
        partnerRowId: null,
        date: bank.date,
        counterparty: bank.counterparty,
        type: 'missing_voucher',
        severity: 'high',
        label: mvAnom.label,
        reason: mvAnom.reason,
        bankFen: bank.amountFen,
        invoiceFen: 0,
        varianceFen: bank.amountFen,
      })
    } else {
      bank.reconcileStatus = 'unreconciled'
    }
  }

  // 4. Unmatched invoice rows (excluding duplicates already recorded above)
  for (const inv of invoiceRows) {
    if (invoiceMatched.has(inv.rowKey)) continue
    if (duplicateRowKeys.has(inv.rowKey)) {
      inv.reconcileStatus = 'anomaly'
      continue
    }
    inv.varianceFen = -inv.amountFen
    if (inv.hasInvoiceColumn && !inv.invoiceNo) {
      const mvAnom = {
        type: 'missing_voucher',
        severity: 'high',
        label: '无票支出/缺失凭证',
        reason: `报销单 ${inv.rowId} 缺失有效发票号码且无对应银行流水`,
      }
      pushAnomaly(inv, mvAnom)
      inv.reconcileStatus = 'anomaly'
      discrepancies.push({
        id: `DISC-MV-${inv.rowId}`,
        rowKey: inv.rowKey,
        sourceFileId: inv.sourceFileId,
        sourceSpaceScope: inv.sourceSpaceScope,
        sheetName: inv.sheetName,
        rowId: inv.rowId,
        partnerRowId: null,
        date: inv.date,
        counterparty: inv.counterparty,
        type: 'missing_voucher',
        severity: 'high',
        label: mvAnom.label,
        reason: mvAnom.reason,
        bankFen: 0,
        invoiceFen: inv.amountFen,
        varianceFen: -inv.amountFen,
      })
      continue
    }
    const taxAnom = detectRowTaxMismatch(inv)
    if (taxAnom) {
      pushAnomaly(inv, taxAnom)
      inv.reconcileStatus = 'anomaly'
      discrepancies.push({
        id: `DISC-TAX-${inv.rowId}`,
        rowKey: inv.rowKey,
        sourceFileId: inv.sourceFileId,
        sourceSpaceScope: inv.sourceSpaceScope,
        sheetName: inv.sheetName,
        rowId: inv.rowId,
        partnerRowId: null,
        date: inv.date,
        counterparty: inv.counterparty,
        type: 'tax_mismatch',
        severity: 'high',
        label: taxAnom.label,
        reason: taxAnom.reason,
        bankFen: 0,
        invoiceFen: inv.amountFen,
        varianceFen: -inv.amountFen,
      })
      continue
    }
    inv.reconcileStatus = 'unreconciled'
  }

  // 5. Intra-sheet anomaly checks for generic fallback sheets
  for (const row of genericRows) {
    if (duplicateRowKeys.has(row.rowKey)) {
      row.reconcileStatus = 'anomaly'
      continue
    }
    const taxAnom = detectRowTaxMismatch(row)
    if (taxAnom) {
      pushAnomaly(row, taxAnom)
      discrepancies.push({
        id: `DISC-TAX-${row.rowId}`,
        rowKey: row.rowKey,
        sourceFileId: row.sourceFileId,
        sourceSpaceScope: row.sourceSpaceScope,
        sheetName: row.sheetName,
        rowId: row.rowId,
        partnerRowId: null,
        date: row.date,
        counterparty: row.counterparty,
        type: 'tax_mismatch',
        severity: 'high',
        label: taxAnom.label,
        reason: taxAnom.reason,
        bankFen: 0,
        invoiceFen: row.amountFen,
        varianceFen: 0,
      })
    }
    if (row.hasInvoiceColumn && !row.invoiceNo) {
      const mvAnom = {
        type: 'missing_voucher',
        severity: 'high',
        label: '无票支出/缺失凭证',
        reason: `记录 ${row.rowId} 缺少有效发票或凭证号`,
      }
      pushAnomaly(row, mvAnom)
      discrepancies.push({
        id: `DISC-MV-${row.rowId}`,
        rowKey: row.rowKey,
        sourceFileId: row.sourceFileId,
        sourceSpaceScope: row.sourceSpaceScope,
        sheetName: row.sheetName,
        rowId: row.rowId,
        partnerRowId: null,
        date: row.date,
        counterparty: row.counterparty,
        type: 'missing_voucher',
        severity: 'high',
        label: mvAnom.label,
        reason: mvAnom.reason,
        bankFen: 0,
        invoiceFen: row.amountFen,
        varianceFen: 0,
      })
    }
    const cutoffAnom = detectCutoffOrThreshold(row, majorityPeriod, null)
    if (cutoffAnom) {
      pushAnomaly(row, cutoffAnom)
      discrepancies.push({
        id: `DISC-CUT-${row.rowId}`,
        rowKey: row.rowKey,
        sourceFileId: row.sourceFileId,
        sourceSpaceScope: row.sourceSpaceScope,
        sheetName: row.sheetName,
        rowId: row.rowId,
        partnerRowId: null,
        date: row.date,
        counterparty: row.counterparty,
        type: 'cutoff_or_threshold',
        severity: 'medium',
        label: cutoffAnom.label,
        reason: cutoffAnom.reason,
        bankFen: 0,
        invoiceFen: row.amountFen,
        varianceFen: 0,
      })
    }
    row.reconcileStatus = row.anomalies.length > 0 ? 'anomaly' : 'unreconciled'
  }

  // Discrepancy ids embed the (per-file) rowId; keep them unique across multi-file uploads.
  const seenDiscIds = new Map()
  for (const d of discrepancies) {
    const n = (seenDiscIds.get(d.id) ?? 0) + 1
    seenDiscIds.set(d.id, n)
    if (n > 1) d.id = `${d.id}~${n}`
  }

  // Sort discrepancies: high before medium, then |varianceFen| desc
  discrepancies.sort((a, b) => {
    const sevA = a.severity === 'high' ? 0 : 1
    const sevB = b.severity === 'high' ? 0 : 1
    if (sevA !== sevB) return sevA - sevB
    const absDiff = Math.abs(b.varianceFen) - Math.abs(a.varianceFen)
    if (absDiff !== 0) return absDiff
    return String(a.rowId).localeCompare(String(b.rowId))
  })

  return { pairs, discrepancies }
}

// ---- KPIs, Workspace Builder, Filter & Sort -------------------------------------------------------------

export function computeReconciliationKpis(
  bankRows = [],
  invoiceRows = [],
  discrepancies = [],
  genericRows = [],
) {
  let bankOutflowFen = 0
  let reconciledCount = 0
  let reconciledFen = 0
  for (const row of bankRows) {
    if (row.direction === 'outflow') {
      bankOutflowFen += row.amountFen
    }
    if (row.reconcileStatus === 'reconciled' && row.direction === 'outflow') {
      reconciledCount += 1
      reconciledFen += row.amountFen
    }
  }

  let invoiceTotalFen = 0
  for (const row of invoiceRows) {
    invoiceTotalFen += row.amountFen
  }

  let genericTotalFen = 0
  for (const row of genericRows) {
    genericTotalFen += row.amountFen
  }

  const highRiskCount = discrepancies.filter((d) => d.severity === 'high').length
  const mediumRiskCount = discrepancies.filter((d) => d.severity === 'medium').length

  return {
    bankOutflowFen,
    invoiceTotalFen,
    genericTotalFen,
    reconciledCount,
    reconciledFen,
    netVarianceFen: bankOutflowFen - invoiceTotalFen,
    anomalyCount: discrepancies.length,
    highRiskCount,
    mediumRiskCount,
    bankCount: bankRows.length,
    invoiceCount: invoiceRows.length,
    genericCount: genericRows.length,
    isGenericOnly: bankRows.length === 0 && invoiceRows.length === 0 && genericRows.length > 0,
  }
}

export function buildReconciliationModel(sources = []) {
  const bankRows = []
  const invoiceRows = []
  const genericTabs = []
  const genericRows = []
  const bankHeaders = []
  const invoiceHeaders = []

  for (const src of sources) {
    if (!src || shouldSkipSheetName(src.sheetName)) continue
    const normalized = normalizeSheetRows({
      ...src,
      sheetIndex: src.sheetIndex ?? genericTabs.length + 1,
    })
    if (normalized.sheetKind === 'discrepancy') continue

    if (normalized.sheetKind === 'bank') {
      bankRows.push(...normalized.rows)
      for (const h of normalized.rawHeaders) {
        if (h && !bankHeaders.includes(h)) bankHeaders.push(h)
      }
    } else if (normalized.sheetKind === 'invoice') {
      invoiceRows.push(...normalized.rows)
      for (const h of normalized.rawHeaders) {
        if (h && !invoiceHeaders.includes(h)) invoiceHeaders.push(h)
      }
    } else {
      genericRows.push(...normalized.rows)
      genericTabs.push({
        id: `generic:${src.fileId || src.sheetName || genericTabs.length + 1}`,
        name: String(src.sheetName || src.fileName || `数据表 ${genericTabs.length + 1}`),
        kind: 'generic',
        rawHeaders: normalized.rawHeaders,
        rows: normalized.rows,
      })
    }
  }

  const { discrepancies } = reconcileLedgers({ bankRows, invoiceRows, genericRows })
  const kpis = computeReconciliationKpis(bankRows, invoiceRows, discrepancies, genericRows)

  const tabs = []
  if (bankRows.length > 0) {
    tabs.push({
      id: 'bank',
      name: '银行流水明细',
      kind: 'bank',
      rawHeaders: bankHeaders,
      rows: bankRows,
    })
  }
  if (invoiceRows.length > 0) {
    tabs.push({
      id: 'invoice',
      name: '报销与发票台账',
      kind: 'invoice',
      rawHeaders: invoiceHeaders,
      rows: invoiceRows,
    })
  }
  for (const gTab of genericTabs) {
    tabs.push(gTab)
  }

  const discrepancyRows = discrepancies.map((d, idx) => ({
    rowKey: `discrepancy:${d.id}`,
    sourceFileId: d.sourceFileId,
    sourceSpaceScope: d.sourceSpaceScope,
    sheetId: 'discrepancy',
    sheetName: '对账差异清单',
    rowIndex: idx + 1,
    rowId: d.rowId,
    date: d.date,
    counterparty: d.counterparty,
    summary: d.reason,
    category: d.label,
    direction: 'outflow',
    amountFen: d.bankFen || d.invoiceFen,
    exclTaxFen: null,
    taxFen: null,
    taxRateBps: null,
    invoiceNo: d.partnerRowId,
    hasInvoiceColumn: false,
    matchedRef: d.partnerRowId,
    rawCells: {
      异常类型: d.label,
      风险等级: d.severity === 'high' ? '高风险' : '中风险',
      原因说明: d.reason,
    },
    reconcileStatus: 'anomaly',
    matchedPartnerId: d.partnerRowId,
    varianceFen: d.varianceFen,
    anomalies: [
      {
        type: d.type,
        severity: d.severity,
        label: d.label,
        reason: d.reason,
      },
    ],
  }))

  if (bankRows.length > 0 || invoiceRows.length > 0 || discrepancyRows.length > 0) {
    tabs.push({
      id: 'discrepancy',
      name: '对账差异清单',
      kind: 'discrepancy',
      rawHeaders: ['单号', '日期', '对方户名', '异常类型', '银行金额', '发票金额', '差额', '原因说明'],
      rows: discrepancyRows,
    })
  }

  return {
    tabs,
    bankRows,
    invoiceRows,
    genericRows,
    discrepancies,
    discrepancyRows,
    kpis,
  }
}

/**
 * Filter normalized rows by status pill (`all` | `anomaly` | `unreconciled` | `staged`)
 * and free-text search query.
 */
export function filterLedgerRows(rows, opts = {}) {
  const list = Array.isArray(rows) ? rows : []
  const filter = opts.filter ?? 'all'
  const search = String(opts.search ?? '').trim().toLowerCase()
  const stagedRowKeys = opts.stagedRowKeys instanceof Set ? opts.stagedRowKeys : new Set()

  return list.filter((row) => {
    if (filter === 'anomaly') {
      if (row.reconcileStatus !== 'anomaly' && (!row.anomalies || row.anomalies.length === 0)) {
        return false
      }
    } else if (filter === 'unreconciled') {
      if (row.reconcileStatus === 'reconciled') return false
    } else if (filter === 'staged') {
      if (!stagedRowKeys.has(row.rowKey)) return false
    }

    if (search) {
      const hay = [
        row.rowId,
        row.date,
        row.counterparty,
        row.summary,
        row.category,
        row.invoiceNo,
        row.matchedPartnerId,
        ...(Array.isArray(row.anomalies) ? row.anomalies.map((a) => `${a.label} ${a.reason}`) : []),
        ...Object.values(row.rawCells ?? {}),
      ]
        .filter(Boolean)
        .join(' ')
        .toLowerCase()
      if (!hay.includes(search)) return false
    }

    return true
  })
}

const STATUS_SORT_ORDER = {
  anomaly: 0,
  unreconciled: 1,
  reconciled: 2,
}

/**
 * Sort normalized rows deterministically without mutating the input array.
 */
export function sortLedgerRows(rows, sortBy = 'date', sortDir = 'asc') {
  const list = Array.isArray(rows) ? [...rows] : []
  const dir = sortDir === 'desc' ? -1 : 1

  list.sort((a, b) => {
    let cmp = 0
    if (sortBy === 'amountFen') {
      cmp = (a.amountFen ?? 0) - (b.amountFen ?? 0)
    } else if (sortBy === 'varianceFen') {
      cmp = (a.varianceFen ?? 0) - (b.varianceFen ?? 0)
    } else if (sortBy === 'reconcileStatus') {
      cmp =
        (STATUS_SORT_ORDER[a.reconcileStatus] ?? 9) -
        (STATUS_SORT_ORDER[b.reconcileStatus] ?? 9)
    } else if (sortBy === 'counterparty') {
      cmp = String(a.counterparty ?? '').localeCompare(String(b.counterparty ?? ''), 'zh-CN')
    } else if (sortBy === 'rowId') {
      cmp = String(a.rowId ?? '').localeCompare(String(b.rowId ?? ''), 'en')
    } else {
      cmp = String(a.date ?? '').localeCompare(String(b.date ?? ''), 'en')
    }
    if (cmp !== 0) return cmp * dir
    return (a.rowIndex ?? 0) - (b.rowIndex ?? 0)
  })

  return list
}
