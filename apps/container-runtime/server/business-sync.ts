// Domain-agnostic Store Project Control Plane `business-sync` Reporter facade.
// Strictly conforms to agentrouter-store `docs/project-business-sync-contract.md` (`z.strictObject`).
export { computeFifoLotBalances } from './domains/business-sync/fifo-lots.ts'
export { StoreBusinessSyncReporter } from './domains/business-sync/reporter.ts'
export {
  buildBusinessSyncSnapshot,
  buildChunkedBusinessSyncBatches,
} from './domains/business-sync/snapshot-builder.ts'
export {
  sanitizeSyncError,
  type BusinessSyncPayload,
  type BusinessSyncRunResult,
  type FifoBalanceSplit,
  type FifoDeltaResult,
  type FifoLedgerRow,
} from './domains/business-sync/types.ts'
