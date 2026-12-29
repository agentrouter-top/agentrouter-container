// Finance Copilot starter dataset manifest, fen formatting helpers & accounting invariants.

import {
  STARTER_BANK_HEADERS,
  STARTER_BANK_ITEMS,
  type FinanceStarterBankRow,
} from './starter-bank-items.ts'
import {
  STARTER_INVOICE_HEADERS,
  STARTER_INVOICE_ITEMS,
  type FinanceStarterInvoiceRow,
} from './starter-invoice-items.ts'

export {
  STARTER_BANK_HEADERS,
  STARTER_BANK_ITEMS,
  STARTER_INVOICE_HEADERS,
  STARTER_INVOICE_ITEMS,
  type FinanceStarterBankRow,
  type FinanceStarterInvoiceRow,
}

export function fenToYuanNumericString(fen: number): string {
  const neg = fen < 0
  const abs = Math.abs(Math.round(fen))
  const yuan = Math.trunc(abs / 100)
  const rem = String(abs % 100).padStart(2, '0')
  return `${neg ? '-' : ''}${yuan}.${rem}`
}

export function fenToYuanNumber(fen: number): number {
  return Number(fenToYuanNumericString(fen))
}

export const FINANCE_STARTER_DATASET = {
  title: '2026年12月华东运营中心月度资金与报销对账',
  periodMonth: '2026-12',
  entityName: '华东运营中心',
  bankFilename: '银行流水明细_2026-12.csv',
  invoiceFilename: '报销与发票台账_2026-12.csv',
  workbookFilename: '2026年12月华东运营中心对账工作簿.xlsx',
  bankHeaders: [...STARTER_BANK_HEADERS],
  invoiceHeaders: [...STARTER_INVOICE_HEADERS],
  bankItems: STARTER_BANK_ITEMS,
  invoiceItems: STARTER_INVOICE_ITEMS,
  expectedKpis: {
    bankCount: 18,
    invoiceCount: 17,
    bankOutflowFen: 15_619_130,
    invoiceTotalFen: 13_991_130,
    reconciledCount: 12,
    reconciledFen: 9_658_130,
    netVarianceFen: 1_628_000,
    anomalyCount: 6,
  },
} as const

export function assertStarterDatasetAccountingInvariants(): void {
  let bankSumFen = 0
  for (const row of STARTER_BANK_ITEMS) {
    if (!Number.isSafeInteger(row.amountFen) || row.amountFen <= 0) {
      throw new Error(`Invalid starter bank row amountFen on ${row.rowId}: ${row.amountFen}`)
    }
    bankSumFen += row.amountFen
  }

  let invoiceSumFen = 0
  for (const row of STARTER_INVOICE_ITEMS) {
    if (
      !Number.isSafeInteger(row.amountFen) ||
      !Number.isSafeInteger(row.exclTaxFen) ||
      !Number.isSafeInteger(row.taxFen) ||
      row.amountFen <= 0 ||
      row.exclTaxFen < 0 ||
      row.taxFen < 0
    ) {
      throw new Error(`Invalid starter invoice integer-fen fields on ${row.rowId}`)
    }
    if (row.exclTaxFen + row.taxFen !== row.amountFen) {
      throw new Error(
        `Starter invoice fen mismatch on ${row.rowId}: exclTaxFen(${row.exclTaxFen}) + taxFen(${row.taxFen}) !== amountFen(${row.amountFen})`,
      )
    }
    invoiceSumFen += row.amountFen
  }

  const exp = FINANCE_STARTER_DATASET.expectedKpis
  if (
    STARTER_BANK_ITEMS.length !== exp.bankCount ||
    STARTER_INVOICE_ITEMS.length !== exp.invoiceCount ||
    bankSumFen !== exp.bankOutflowFen ||
    invoiceSumFen !== exp.invoiceTotalFen ||
    bankSumFen - invoiceSumFen !== exp.netVarianceFen
  ) {
    throw new Error(
      `Starter dataset accounting total mismatch: bankSum=${bankSumFen}, invoiceSum=${invoiceSumFen}, expected=${JSON.stringify(exp)}`,
    )
  }
}
