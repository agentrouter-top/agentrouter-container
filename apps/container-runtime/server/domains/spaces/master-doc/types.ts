// Shared types, constants & request validation for Linked Master Document compilation.

import { z } from 'zod'
import type { SandboxArea } from '@agentrouter-top/container-protocol'

export const DOCX_MIME =
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document'

export const MAX_SECTION_COUNT = 200
export const MAX_FACT_FILES = 100
export const MAX_FACT_ENTRIES = 10_000
export const MAX_UNRESOLVED_PLACEHOLDERS = 50

export const CompileMasterDocBodySchema = z
  .object({
    manifestPath: z.string().trim().min(1).max(256).optional(),
    saveToDeliverables: z.boolean().optional().default(false),
    filename: z.string().trim().min(1).max(180).optional(),
  })
  .default({ saveToDeliverables: false })

export interface SpaceFileRecord {
  id: string
  area: SandboxArea
  path: string
  filename: string
  mimeType: string
  sha256: string
  storageRelPath: string
  updatedAtMs: number
}

export interface ParsedSectionDecl {
  moduleId?: string
  title?: string
  path: string
}

export interface ParsedManifest {
  docId?: string
  title?: string
  version?: string
  factsImport: string[]
  inlineFacts: Record<string, unknown>
  sections: ParsedSectionDecl[]
  linkedManifestPath?: string
}

export interface RawSectionInput {
  decl: ParsedSectionDecl
  file: SpaceFileRecord
  rawText: string
}

export function makeEmptyMasterDocResponse() {
  return {
    available: false,
    manifestPath: null,
    docId: null,
    title: null,
    version: null,
    markdown: '',
    sourceMap: [],
    facts: {},
    factsCount: 0,
    unresolvedRefs: [],
  }
}
