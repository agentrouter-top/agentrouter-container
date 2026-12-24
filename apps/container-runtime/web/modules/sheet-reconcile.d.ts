export type SheetKind = 'bank' | 'invoice' | 'discrepancy' | 'generic'

export type AnomalyType =
  | 'duplicate'
  | 'tax_mismatch'
  | 'amount_diff'
  | 'missing_voucher'
  | 'cutoff_or_threshold'

export type SpaceScope = 'project' | 'shared_customer' | 'shared_studio'

export type ReconcileStatus = 'reconciled' | 'unreconciled' | 'anomaly'

export type RowFilterMode = 'all' | 'anomaly' | 'unreconciled' | 'staged'

export type RowSortField =
  | 'date'
  | 'counterparty'
  | 'amountFen'
  | 'varianceFen'
  | 'reconcileStatus'
  | 'rowId'

export type SortDirection = 'asc' | 'desc'

export interface LedgerAnomaly {
  type: AnomalyType
  severity: 'high' | 'medium'
  label: string
  reason: string
}

export interface NormalizedLedgerRow {
  rowKey: string
  sourceFileId: string
  sourceSpaceScope: SpaceScope
  sheetId: string
  sheetName: string
  rowIndex: number
  rowId: string
  date: string
  counterparty: string
  summary: string
  category: string
  direction: 'outflow' | 'inflow'
  amountFen: number
  exclTaxFen: number | null
  taxFen: number | null
  taxRateBps: number | null
  invoiceNo: string | null
  hasInvoiceColumn: boolean
  matchedRef: string | null
  rawCells: Record<string, string>
  reconcileStatus: ReconcileStatus
  matchedPartnerId: string | null
  varianceFen: number
  anomalies: LedgerAnomaly[]
}

export interface DiscrepancyRecord {
  id: string
  rowKey: string
  sourceFileId: string
  sourceSpaceScope: SpaceScope
  sheetName: string
  rowId: string
  partnerRowId: string | null
  date: string
  counterparty: string
  type: AnomalyType
  severity: 'high' | 'medium'
  label: string
  reason: string
  bankFen: number
  invoiceFen: number
  varianceFen: number
}

export interface RawSheetSource {
  fileId?: string
  spaceScope?: SpaceScope
  fileName?: string
  sheetName: string
  rows: (string | number | boolean | null | undefined)[][]
  sheetKindHint?: SheetKind
  sheetIndex?: number
  rowIdPrefix?: string
}

export interface HeaderMappingResult {
  rawHeaders: string[]
  fieldToIndex: Record<string, number>
  unmappedHeaders: Array<{ header: string; index: number }>
}

export interface NormalizedSheetResult {
  sheetKind: SheetKind
  rawHeaders: string[]
  rows: NormalizedLedgerRow[]
}

export interface ReconciliationKpis {
  bankOutflowFen: number
  invoiceTotalFen: number
  genericTotalFen: number
  reconciledCount: number
  reconciledFen: number
  netVarianceFen: number
  anomalyCount: number
  highRiskCount: number
  mediumRiskCount: number
  bankCount: number
  invoiceCount: number
  genericCount: number
  isGenericOnly: boolean
}

export interface ReconciliationTab {
  id: string
  name: string
  kind: SheetKind
  rawHeaders: string[]
  rows: NormalizedLedgerRow[]
}

export interface ReconciliationModel {
  tabs: ReconciliationTab[]
  bankRows: NormalizedLedgerRow[]
  invoiceRows: NormalizedLedgerRow[]
  genericRows: NormalizedLedgerRow[]
  discrepancies: DiscrepancyRecord[]
  discrepancyRows: NormalizedLedgerRow[]
  kpis: ReconciliationKpis
}

export const SKIP_INGESTION_SHEET_NAMES: Set<string>

export function parseYuanToFen(raw: unknown): number | null
export function formatFenToYuan(
  fen: number,
  opts?: { signed?: boolean; currency?: boolean },
): string
export function mapHeaderColumns(headers: string[]): HeaderMappingResult
export function shouldSkipSheetName(sheetName: string): boolean
export function classifySheetKind(
  sheetName: string,
  fileName?: string,
  headers?: string[],
): SheetKind
export function normalizeDateString(raw: unknown): string
export function parseTaxRateBps(raw: unknown): number | null
export function formatTaxRateBps(bps: number | null | undefined): string
export function normalizeSheetRows(source: RawSheetSource): NormalizedSheetResult
export function reconcileLedgers(input: {
  bankRows?: NormalizedLedgerRow[]
  invoiceRows?: NormalizedLedgerRow[]
  genericRows?: NormalizedLedgerRow[]
}): {
  pairs: Array<{ bank: NormalizedLedgerRow; invoice: NormalizedLedgerRow }>
  discrepancies: DiscrepancyRecord[]
}
export function computeReconciliationKpis(
  bankRows?: NormalizedLedgerRow[],
  invoiceRows?: NormalizedLedgerRow[],
  discrepancies?: DiscrepancyRecord[],
  genericRows?: NormalizedLedgerRow[],
): ReconciliationKpis
export function buildReconciliationModel(sources: RawSheetSource[]): ReconciliationModel
export function filterLedgerRows(
  rows: NormalizedLedgerRow[],
  opts?: {
    filter?: RowFilterMode
    search?: string
    stagedRowKeys?: Set<string>
  },
): NormalizedLedgerRow[]
export function sortLedgerRows(
  rows: NormalizedLedgerRow[],
  sortBy?: RowSortField,
  sortDir?: SortDirection,
): NormalizedLedgerRow[]
