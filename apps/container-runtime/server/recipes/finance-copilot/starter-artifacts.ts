// Deterministic Finance Copilot starter CSV + 4-sheet XLSX workbook builder with single-flight memoization.

import {
  buildXlsxWorkbookBuffer,
  exportRowsToCsvBytes,
  type CsvCellInput,
  type XlsxCellInput,
  type XlsxSheetInput,
} from '../../../web/modules/sheet-ooxml.js'
import {
  buildReconciliationModel,
  formatFenToYuan,
  type ReconciliationModel,
} from '../../../web/modules/sheet-reconcile.js'
import {
  assertStarterDatasetAccountingInvariants,
  fenToYuanNumber,
  fenToYuanNumericString,
  FINANCE_STARTER_DATASET,
  STARTER_BANK_HEADERS,
  STARTER_BANK_ITEMS,
  STARTER_INVOICE_HEADERS,
  STARTER_INVOICE_ITEMS,
} from './starter-dataset.ts'

export const STARTER_WORKBOOK_COL_WIDTHS = {
  summary: [22, 20, 46] as number[],
  bank: [18, 14, 28, 38, 16, 16, 28, 20] as number[],
  invoice: [18, 14, 28, 40, 16, 16, 16, 14, 10, 22, 12] as number[],
  discrepancy: [16, 18, 18, 14, 28, 18, 12, 16, 16, 16, 48] as number[],
} as const

export interface BuiltFinanceStarterArtifacts {
  bankCsvBytes: Uint8Array
  invoiceCsvBytes: Uint8Array
  workbookBytes: Uint8Array
  model: ReconciliationModel
  openingMessage: string
}

function buildStarterCsvRows(): {
  bankCsvRows: CsvCellInput[][]
  invoiceCsvRows: CsvCellInput[][]
  bankRawRows: (string | number)[][]
  invoiceRawRows: (string | number)[][]
  bankXlsxRows: XlsxCellInput[][]
  invoiceXlsxRows: XlsxCellInput[][]
} {
  const bankCsvRows: CsvCellInput[][] = STARTER_BANK_ITEMS.map((item) => [
    item.rowId,
    item.date,
    item.counterparty,
    item.summary,
    item.category,
    { value: fenToYuanNumericString(item.amountFen), numeric: true },
    item.accountName,
    item.remark,
  ])

  const invoiceCsvRows: CsvCellInput[][] = STARTER_INVOICE_ITEMS.map((item) => [
    item.rowId,
    item.date,
    item.counterparty,
    item.summary,
    item.category,
    { value: fenToYuanNumericString(item.amountFen), numeric: true },
    { value: fenToYuanNumericString(item.exclTaxFen), numeric: true },
    { value: fenToYuanNumericString(item.taxFen), numeric: true },
    item.taxRate,
    item.invoiceNo,
    item.submitter,
  ])

  const bankRawRows: (string | number)[][] = [
    [...STARTER_BANK_HEADERS],
    ...STARTER_BANK_ITEMS.map((item): (string | number)[] => [
      item.rowId,
      item.date,
      item.counterparty,
      item.summary,
      item.category,
      fenToYuanNumericString(item.amountFen),
      item.accountName,
      item.remark,
    ]),
  ]

  const invoiceRawRows: (string | number)[][] = [
    [...STARTER_INVOICE_HEADERS],
    ...STARTER_INVOICE_ITEMS.map((item): (string | number)[] => [
      item.rowId,
      item.date,
      item.counterparty,
      item.summary,
      item.category,
      fenToYuanNumericString(item.amountFen),
      fenToYuanNumericString(item.exclTaxFen),
      fenToYuanNumericString(item.taxFen),
      item.taxRate,
      item.invoiceNo,
      item.submitter,
    ]),
  ]

  const bankXlsxRows: XlsxCellInput[][] = [
    [...STARTER_BANK_HEADERS],
    ...STARTER_BANK_ITEMS.map((item): XlsxCellInput[] => [
      item.rowId,
      item.date,
      item.counterparty,
      item.summary,
      item.category,
      { value: fenToYuanNumber(item.amountFen), type: 'currency' },
      item.accountName,
      item.remark,
    ]),
  ]

  const invoiceXlsxRows: XlsxCellInput[][] = [
    [...STARTER_INVOICE_HEADERS],
    ...STARTER_INVOICE_ITEMS.map((item): XlsxCellInput[] => [
      item.rowId,
      item.date,
      item.counterparty,
      item.summary,
      item.category,
      { value: fenToYuanNumber(item.amountFen), type: 'currency' },
      { value: fenToYuanNumber(item.exclTaxFen), type: 'currency' },
      { value: fenToYuanNumber(item.taxFen), type: 'currency' },
      item.taxRate,
      item.invoiceNo,
      item.submitter,
    ]),
  ]

  return { bankCsvRows, invoiceCsvRows, bankRawRows, invoiceRawRows, bankXlsxRows, invoiceXlsxRows }
}

function buildSummarySheetRows(model: ReconciliationModel): XlsxCellInput[][] {
  const { kpis } = model
  return [
    ['指标项目', '数值 / 口径', '备注说明'],
    ['对账主体', FINANCE_STARTER_DATASET.entityName, `会计期间 ${FINANCE_STARTER_DATASET.periodMonth}`],
    ['银行流水笔数', kpis.bankCount, '招行上海基本户 6214****8801 支出明细'],
    ['银行支出总额（元）', { value: fenToYuanNumber(kpis.bankOutflowFen), type: 'currency' }, `精确分值 ${kpis.bankOutflowFen} 分`],
    ['报销与发票笔数', kpis.invoiceCount, '已提交费用报销及进项发票台账'],
    ['发票/报销总额（元）', { value: fenToYuanNumber(kpis.invoiceTotalFen), type: 'currency' }, `精确分值 ${kpis.invoiceTotalFen} 分`],
    ['已平账笔数', kpis.reconciledCount, '双边金额、日期与税率均核对一致'],
    ['已平账金额（元）', { value: fenToYuanNumber(kpis.reconciledFen), type: 'currency' }, `精确分值 ${kpis.reconciledFen} 分`],
    ['未平账净差额（元）', { value: fenToYuanNumber(kpis.netVarianceFen), type: 'currency' }, '银行支出总额 - 发票/报销总额'],
    ['异常风险项数', kpis.anomalyCount, `高风险 ${kpis.highRiskCount} 项 · 中风险 ${kpis.mediumRiskCount} 项`],
  ]
}

function buildDiscrepancySheetRows(model: ReconciliationModel): XlsxCellInput[][] {
  const header: XlsxCellInput[] = [
    '差异编号',
    '单号',
    '关联单号',
    '日期',
    '对方户名',
    '异常类型',
    '风险等级',
    '银行金额（元）',
    '发票金额（元）',
    '差额（元）',
    '原因说明',
  ]
  const rows = model.discrepancies.map((d): XlsxCellInput[] => [
    d.id,
    d.rowId,
    d.partnerRowId ?? '',
    d.date,
    d.counterparty,
    d.label,
    d.severity === 'high' ? '高风险' : '中风险',
    { value: fenToYuanNumber(d.bankFen), type: 'currency' },
    { value: fenToYuanNumber(d.invoiceFen), type: 'currency' },
    { value: fenToYuanNumber(d.varianceFen), type: 'currency' },
    d.reason,
  ])
  return [header, ...rows]
}

export function assertStarterReconciliationInvariants(model: ReconciliationModel): void {
  assertStarterDatasetAccountingInvariants()
  const exp = FINANCE_STARTER_DATASET.expectedKpis
  const { kpis } = model
  if (
    kpis.bankCount !== exp.bankCount ||
    kpis.invoiceCount !== exp.invoiceCount ||
    kpis.bankOutflowFen !== exp.bankOutflowFen ||
    kpis.invoiceTotalFen !== exp.invoiceTotalFen ||
    kpis.reconciledCount !== exp.reconciledCount ||
    kpis.reconciledFen !== exp.reconciledFen ||
    kpis.netVarianceFen !== exp.netVarianceFen ||
    kpis.anomalyCount !== exp.anomalyCount
  ) {
    throw new Error(
      `Starter dataset KPI invariant mismatch: got ${JSON.stringify(kpis)}, expected ${JSON.stringify(exp)}`,
    )
  }
}

async function computeFinanceStarterArtifactsUncached(): Promise<BuiltFinanceStarterArtifacts> {
  assertStarterDatasetAccountingInvariants()
  const {
    bankCsvRows,
    invoiceCsvRows,
    bankRawRows,
    invoiceRawRows,
    bankXlsxRows,
    invoiceXlsxRows,
  } = buildStarterCsvRows()

  const bankCsvBytes = exportRowsToCsvBytes(bankCsvRows, [...STARTER_BANK_HEADERS])
  const invoiceCsvBytes = exportRowsToCsvBytes(invoiceCsvRows, [...STARTER_INVOICE_HEADERS])

  const model = buildReconciliationModel([
    {
      fileName: FINANCE_STARTER_DATASET.bankFilename,
      sheetName: '银行流水明细',
      rows: bankRawRows,
      sheetKindHint: 'bank',
    },
    {
      fileName: FINANCE_STARTER_DATASET.invoiceFilename,
      sheetName: '报销与发票台账',
      rows: invoiceRawRows,
      sheetKindHint: 'invoice',
    },
  ])
  assertStarterReconciliationInvariants(model)

  const workbookSheets: XlsxSheetInput[] = [
    {
      name: '对账汇总',
      rows: buildSummarySheetRows(model),
      colWidths: [...STARTER_WORKBOOK_COL_WIDTHS.summary],
    },
    {
      name: '银行流水明细',
      rows: bankXlsxRows,
      colWidths: [...STARTER_WORKBOOK_COL_WIDTHS.bank],
    },
    {
      name: '报销与发票台账',
      rows: invoiceXlsxRows,
      colWidths: [...STARTER_WORKBOOK_COL_WIDTHS.invoice],
    },
    {
      name: '对账差异清单',
      rows: buildDiscrepancySheetRows(model),
      colWidths: [...STARTER_WORKBOOK_COL_WIDTHS.discrepancy],
    },
  ]

  const workbookBytes = await buildXlsxWorkbookBuffer(workbookSheets)

  const { kpis } = model
  const openingMessage = [
    `**${FINANCE_STARTER_DATASET.title}**：已自动平账 **${kpis.reconciledCount} 笔**（${formatFenToYuan(kpis.reconciledFen)}）· 未平账净差额 **${formatFenToYuan(kpis.netVarianceFen, { signed: true })}** · 检出 **${kpis.anomalyCount} 项待核异常**`,
    `- **对账明细与工作簿**：\`${FINANCE_STARTER_DATASET.bankFilename}\`（${kpis.bankCount} 笔支出，${formatFenToYuan(kpis.bankOutflowFen)}）、\`${FINANCE_STARTER_DATASET.invoiceFilename}\`（${kpis.invoiceCount} 笔票据，${formatFenToYuan(kpis.invoiceTotalFen)}）、\`${FINANCE_STARTER_DATASET.workbookFilename}\``,
    `- **异常覆盖范围**：无票支出/缺失凭证、流水与发票差额、重复发票报销、6%/13% 税率异常及跨期大额整笔风险`,
    `- **下一步**：在对账工作台中筛选「仅看异常」，勾选待核流水点击 **「标记待核」**（暂存不消耗额度），再提交团队审校与调账编制。`,
  ].join('\n')

  return { bankCsvBytes, invoiceCsvBytes, workbookBytes, model, openingMessage }
}

function cloneBuiltArtifacts(cached: BuiltFinanceStarterArtifacts): BuiltFinanceStarterArtifacts {
  return {
    bankCsvBytes: cached.bankCsvBytes.slice(),
    invoiceCsvBytes: cached.invoiceCsvBytes.slice(),
    workbookBytes: cached.workbookBytes.slice(),
    model: structuredClone(cached.model),
    openingMessage: cached.openingMessage,
  }
}

export function createMemoizedStarterArtifactsBuilder(
  computeFn: () => Promise<BuiltFinanceStarterArtifacts>,
): {
  build: () => Promise<BuiltFinanceStarterArtifacts>
  reset: () => void
} {
  let cachedPromise: Promise<BuiltFinanceStarterArtifacts> | null = null
  return {
    async build(): Promise<BuiltFinanceStarterArtifacts> {
      if (!cachedPromise) {
        const pending = computeFn().catch((err) => {
          if (cachedPromise === pending) cachedPromise = null
          throw err
        })
        cachedPromise = pending
      }
      const resolved = await cachedPromise
      return cloneBuiltArtifacts(resolved)
    },
    reset(): void {
      cachedPromise = null
    },
  }
}

const defaultStarterArtifactsMemo = createMemoizedStarterArtifactsBuilder(
  computeFinanceStarterArtifactsUncached,
)

export function buildFinanceStarterArtifacts(): Promise<BuiltFinanceStarterArtifacts> {
  return defaultStarterArtifactsMemo.build()
}
