// Deterministic reconciliation anomaly detectors (tax mismatch, cutoff/threshold, duplicates).

import {
  daysBetweenIsoDates,
  formatFenToYuan,
  formatTaxRateBps,
  normalizeCounterpartyKey,
  parseIsoDateUtcMs,
  SERVICE_6PCT_KEYWORDS,
} from './parse-and-format.js'

export function inferMajorityPeriodMonth(rows) {
  const counts = new Map()
  for (const r of rows) {
    if (parseIsoDateUtcMs(r.date) === null) continue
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

export function pushAnomaly(row, anomaly) {
  if (!row.anomalies.some((a) => a.type === anomaly.type && a.reason === anomaly.reason)) {
    row.anomalies.push(anomaly)
  }
}

export function detectRowTaxMismatch(row) {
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

export function isLargeRoundAmount(amountFen) {
  return amountFen >= 1_000_000 && amountFen % 100_000 === 0
}

export function detectCutoffOrThreshold(row, majorityPeriod, pairedPartnerDate) {
  const reasons = []
  const rowMonth = String(row.date ?? '').slice(0, 7)
  if (majorityPeriod && parseIsoDateUtcMs(row.date) !== null && /^\d{4}-\d{2}$/.test(rowMonth) && rowMonth !== majorityPeriod) {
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

export function normalizeInvoiceCompareKey(invoiceNo) {
  return String(invoiceNo ?? '')
    .trim()
    .replace(/\s+/g, '')
    .toUpperCase()
}

export function detectDuplicateInvoiceRows(rows) {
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
