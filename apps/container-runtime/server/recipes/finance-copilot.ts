// Thin facade for Finance Copilot (finance-copilot-v1) agent instructions, starter dataset,
// memoized OOXML/CSV starter artifacts, and transactional project seeding.
// Preserves 100% export parity across cohesive submodules under ./finance-copilot/*.

export { FINANCE_AGENT_INSTRUCTIONS_MD } from './finance-copilot/instructions.ts'
export {
  FINANCE_STARTER_DATASET,
  assertStarterDatasetAccountingInvariants,
  type FinanceStarterBankRow,
  type FinanceStarterInvoiceRow,
} from './finance-copilot/starter-dataset.ts'
export {
  STARTER_WORKBOOK_COL_WIDTHS,
  assertStarterReconciliationInvariants,
  buildFinanceStarterArtifacts,
  type BuiltFinanceStarterArtifacts,
} from './finance-copilot/starter-artifacts.ts'
export {
  prepareFinanceStarterFiles,
  seedFinanceStarterProjectFiles,
  type PreparedFinanceStarterBundle,
  type PreparedFinanceStarterFile,
} from './finance-copilot/starter-seeder.ts'
