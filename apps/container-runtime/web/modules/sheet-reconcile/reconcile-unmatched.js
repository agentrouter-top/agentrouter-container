// Unmatched bank outflow, unmatched invoice, and generic tabular intra-sheet anomaly passes.

import {
  detectCutoffOrThreshold,
  detectRowTaxMismatch,
  pushAnomaly,
} from './anomaly-detectors.js'
import { formatFenToYuan } from './parse-and-format.js'

export function collectUnmatchedAndGenericAnomalies({
  bankRows,
  invoiceRows,
  genericRows,
  bankMatched,
  invoiceMatched,
  duplicateRowKeys,
  majorityPeriod,
  discrepancies,
}) {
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
}
