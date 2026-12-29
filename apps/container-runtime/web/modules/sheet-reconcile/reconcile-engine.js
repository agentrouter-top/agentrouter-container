// Cross-sheet ledger reconciliation orchestrator combining 3-pass matching and 5 anomaly detectors.

import {
  detectCutoffOrThreshold,
  detectDuplicateInvoiceRows,
  detectRowTaxMismatch,
  inferMajorityPeriodMonth,
  pushAnomaly,
} from './anomaly-detectors.js'
import { matchBankAndInvoiceLedgers } from './matching-passes.js'
import { formatFenToYuan } from './parse-and-format.js'
import { collectUnmatchedAndGenericAnomalies } from './reconcile-unmatched.js'

export function reconcileLedgers({ bankRows = [], invoiceRows = [], genericRows = [] }) {
  const { bankMatched, invoiceMatched, pairs } = matchBankAndInvoiceLedgers(bankRows, invoiceRows)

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


  collectUnmatchedAndGenericAnomalies({
    bankRows,
    invoiceRows,
    genericRows,
    bankMatched,
    invoiceMatched,
    duplicateRowKeys,
    majorityPeriod,
    discrepancies,
  })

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
