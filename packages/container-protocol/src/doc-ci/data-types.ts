// Additive Structured Requirement Ledger & Data-Source Binding contracts (`@agentrouter-top/container-protocol`).
// ZERO Node-FS / Node-only dependencies — shared identically by agent-bridge & container-runtime server.
import { z } from 'zod'

const SAFE_NAMESPACE_RE = /^[a-zA-Z0-9_\u4e00-\u9fff][a-zA-Z0-9_.\-\u4e00-\u9fff]{0,63}$/

export const DEFAULT_REQUIREMENTS_LEDGER_PATH = 'working/data/requirements.json'

export const DocDataSourceTypeSchema = z.enum(['json', 'csv', 'sqlite'])
export type DocDataSourceType = z.infer<typeof DocDataSourceTypeSchema>

export const DocDataSourceSchema = z.object({
  namespace: z
    .string()
    .trim()
    .min(1)
    .max(64)
    .regex(SAFE_NAMESPACE_RE, 'Data source namespace must contain safe identifier characters'),
  type: DocDataSourceTypeSchema,
  path: z
    .string()
    .trim()
    .min(1)
    .max(512)
    .refine(
      (raw) =>
        Boolean(raw) &&
        !raw.includes('\0') &&
        !raw.startsWith('/') &&
        !raw.startsWith('\\') &&
        !/^[A-Za-z]:/.test(raw) &&
        !raw
          .replace(/\\/g, '/')
          .split('/')
          .some((s) => s === '' || s === '.' || s === '..'),
      { message: 'Data source path must be a safe relative path inside the workspace' },
    ),
  queries: z.record(z.string().trim().min(1).max(64), z.string().trim().min(1).max(2000)).optional(),
})
export type DocDataSource = z.infer<typeof DocDataSourceSchema>

export interface DocAssembleDataSourceRecord {
  namespace: string
  path: string
  type: DocDataSourceType
  sha256: string
  keysLoaded: number
  tablesLoaded: number
}

export interface StructuredDataTable {
  columns: string[]
  rows: Array<Record<string, string>>
}

export const RequirementStatusSchema = z.enum([
  'unmapped',
  'in_progress',
  'addressed',
  'partial',
  'deviated',
  'waived',
])
export type RequirementStatus = z.infer<typeof RequirementStatusSchema>

export const RequirementRecordSchema = z.object({
  reqId: z.string().trim().min(1).max(128),
  title: z.string().trim().min(1).max(240).optional(),
  requirement: z.string().trim().min(1).max(1200).optional(),
  sourceRef: z.string().trim().min(1).max(240),
  mandatory: z.boolean().default(false),
  weight: z.number().min(0).max(1000).optional(),
  category: z.string().trim().min(1).max(64).optional(),
  ownerModule: z.string().trim().min(1).max(240).optional(),
  status: RequirementStatusSchema.default('unmapped'),
  responseSummary: z.string().trim().max(600).optional(),
  deviationNote: z.string().trim().max(400).optional(),
  evidenceRef: z.string().trim().max(300).optional(),
  keywords: z.array(z.string().trim().min(1).max(120)).max(20).optional(),
  updatedAt: z.string(),
})
export type RequirementRecord = z.infer<typeof RequirementRecordSchema>

export const RequirementInputSchema = z.object({
  reqId: z.string().trim().min(1).max(128),
  title: z.string().trim().min(1).max(240).optional(),
  requirement: z.string().trim().min(1).max(1200).optional(),
  sourceRef: z.string().trim().min(1).max(240).optional(),
  mandatory: z.boolean().optional(),
  weight: z.number().min(0).max(1000).optional(),
  category: z.string().trim().min(1).max(64).optional(),
  ownerModule: z.string().trim().min(1).max(240).optional(),
  status: RequirementStatusSchema.optional(),
  responseSummary: z.string().trim().max(600).optional(),
  deviationNote: z.string().trim().max(400).optional(),
  evidenceRef: z.string().trim().max(300).optional(),
  keywords: z.array(z.string().trim().min(1).max(120)).max(20).optional(),
})
export type RequirementInput = z.input<typeof RequirementInputSchema>

export const RequirementsLedgerFileSchema = z.object({
  version: z.literal(1).default(1),
  updatedAt: z.string(),
  requirements: z.array(RequirementRecordSchema).default([]),
})
export type RequirementsLedgerFile = z.infer<typeof RequirementsLedgerFileSchema>

export interface RequirementSummaryStats {
  total: number
  mandatoryTotal: number
  mandatoryAddressed: number
  mandatoryGaps: number
  optionalTotal: number
  optionalAddressed: number
  coveragePct: number
  mandatoryCoveragePct: number
}

export type RequirementGapReason =
  | 'unmapped_mandatory'
  | 'unaddressed_mandatory'
  | 'missing_evidence_mandatory'
  | 'missing_owner_module_file'
  | 'missing_evidence_file'
  | 'evidence_not_verified_in_doc'
  | 'waived_mandatory_without_note'
  | 'unmapped_optional'
  | 'unaddressed_optional'

export interface RequirementCoverageGap {
  reqId: string
  title?: string
  sourceRef: string
  mandatory: boolean
  weight?: number
  ownerModule?: string
  evidenceRef?: string
  status: RequirementStatus
  severity: 'error' | 'warn'
  reason: RequirementGapReason
  message: string
}

export interface UnresolvedDataLinkFinding {
  token: string
  kind: 'data' | 'fact' | 'data_table' | 'compliance_matrix'
  line: number
}
