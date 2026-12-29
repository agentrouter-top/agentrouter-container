// Bilingual header auto-mapper & sheet-kind classifier for reconciliation workbooks.

export const SKIP_INGESTION_SHEET_NAMES = new Set([
  '对账汇总',
  '对账差异清单',
  'summary',
  'discrepancies',
])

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
