// Reconciliation KPI calculation, workspace model assembly, filtering, and deterministic sorting.

import { normalizeSheetRows } from './normalize-rows.js'
import { shouldSkipSheetName } from './headers-and-sheets.js'
import { reconcileLedgers } from './reconcile-engine.js'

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
