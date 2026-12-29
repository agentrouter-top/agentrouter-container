// Read-only types & Zod schemas for XuZhang Studio Project Evidence Ledger
// (`facts-ledger.json` / `facts.json` + Personal Vault `vault-links.json`).
import { z } from 'zod'
import type { VaultAuthority, VaultLinkEntry } from '@agentrouter-top/container-protocol'

export const MAX_EVIDENCE_JSON_BYTES = 2 * 1024 * 1024
export const MAX_EVIDENCE_FACTS = 500
export const MAX_EVIDENCE_VAULT_LINKS = 200

export const FactAuthoritySchema = z.enum([
  'official_issued',
  'client_confirmed',
  'working_assumption',
])
export type EvidenceFactAuthority = z.infer<typeof FactAuthoritySchema>

const ScalarValueSchema = z
  .union([z.string(), z.number(), z.boolean()])
  .transform((v) => String(v).trim())
  .refine((s) => s.length > 0 && s.length <= 500)

export const RawFactSourceSchema = z.object({
  fileId: z.string().trim().min(1).max(128).optional(),
  path: z.string().trim().min(1).max(512).optional(),
  locator: z.string().trim().min(1).max(160).optional(),
  quote: z.string().trim().max(240).optional(),
})

const RawFactHistorySchema = z.object({
  previousValue: ScalarValueSchema,
  changedAt: z.string().trim().min(1).max(64),
  previousAuthority: FactAuthoritySchema.optional(),
  previousSource: RawFactSourceSchema.optional(),
  notes: z.string().trim().max(500).optional(),
})

export const RawFactRecordSchema = z.object({
  key: z.string().trim().min(1).max(128),
  label: z.string().trim().min(1).max(160).optional(),
  value: ScalarValueSchema,
  unit: z.string().trim().min(1).max(40).optional(),
  category: z.string().trim().min(1).max(64).optional(),
  aliases: z.array(z.string().trim().min(1).max(120)).max(30).optional(),
  authority: FactAuthoritySchema.default('working_assumption'),
  source: RawFactSourceSchema.default({}),
  updatedAt: z.string().trim().min(1).max(64).optional(),
  notes: z.string().trim().max(500).optional(),
  history: z.array(RawFactHistorySchema).max(10).optional(),
})

export const RawFactsLedgerFileSchema = z.object({
  version: z.literal(1).optional().default(1),
  updatedAt: z.string().trim().min(1).max(64).optional(),
  facts: z.array(RawFactRecordSchema).default([]),
})

export interface EvidenceFactSource {
  fileId?: string
  area?: string
  path?: string
  locator?: string
  quote?: string
}

export interface EvidenceFactHistoryItem {
  previousValue: string
  changedAt: string
  previousAuthority?: EvidenceFactAuthority
  notes?: string
}

export interface EvidenceFactItem {
  key: string
  label?: string
  value: string
  unit?: string
  category?: string
  authority: EvidenceFactAuthority
  origin: 'facts_ledger' | 'flat_facts'
  source: EvidenceFactSource
  updatedAt: string | null
  notes?: string
  historyCount: number
  history: EvidenceFactHistoryItem[]
}

export interface EvidenceVaultLinkItem {
  id: string
  title: string
  vaultScope: VaultLinkEntry['vaultScope']
  vaultFileId?: string
  vaultPath?: string
  version?: string
  authority: VaultAuthority
  readOnly: boolean
  localSnapshotPath?: string
  snapshotFileId?: string
  snapshotExists: boolean
  snapshotShaMatches: boolean | null
  excerpt?: string
  notes?: string
}

export interface ProjectEvidenceLedgerSnapshot {
  projectId: string
  updatedAt: string | null
  sources: {
    factsLedgerPath: string | null
    flatFactsPaths: string[]
    vaultLinksPath: string | null
  }
  summary: {
    factCount: number
    officialFactCount: number
    clientConfirmedFactCount: number
    assumptionFactCount: number
    vaultLinkCount: number
    officialVaultLinkCount: number
    referenceVaultLinkCount: number
    draftVaultLinkCount: number
    missingSnapshotCount: number
    hasEvidence: boolean
  }
  facts: EvidenceFactItem[]
  factsTruncated: boolean
  vaultLinks: EvidenceVaultLinkItem[]
  vaultLinksTruncated: boolean
  warnings: string[]
}
