// Native Platform Cross-Version Document Diff & Provenance-Backed Project Facts Ledger MCP Tools:
// - `container_doc_diff`: 0-token structured diff engine for `.md`/`.txt`, `.docx`, and `.xlsx`
//   with critical Chinese/Western numeric/monetary/date/SLA delta extraction and ready-to-post
//   《修订对照表》 Markdown report generation.
// - `container_facts_ledger`: Single Source of Truth project facts ledger with provenance,
//   authority levels, bounded 10-revision value history, cross-document conflict detection
//   (`.md`/`.txt`/`.docx`/`.xlsx`), and `facts.json` export directly interoperable with
//   `doc-project.json` (`factsFiles`), `container_doc_assemble` (`{{fact.*}}`), and
//   `container_doc_ci_run` (`numeric_consistency`).
// Modular extension spread into `createBridgeTools` (`BRIDGE_MCP_TOOL_COUNT: 61 -> 63`).
import { z } from 'zod'
import { runSandboxDocDiff } from './doc-diff/index.ts'
import {
  DEFAULT_FACTS_LEDGER_PATH,
  DEFAULT_FLAT_FACTS_PATH,
  DEFAULT_REQUIREMENTS_LEDGER_PATH,
  FactAuthoritySchema,
  RequirementInputSchema,
  RequirementStatusSchema,
  FactInputSchema,
  runSandboxFactsLedger,
} from './facts-ledger/index.ts'
import { getProjectSandboxDir } from './sandbox.ts'

export * from './doc-diff/index.ts'
export * from './facts-ledger/index.ts'

export const ContainerDocDiffInputSchema = z.object({
  projectId: z.string().trim().min(1).max(128),
  beforePath: z.string().trim().min(1).max(512),
  afterPath: z.string().trim().min(1).max(512),
  format: z.enum(['markdown', 'docx', 'xlsx']).optional(),
  maxHunks: z.number().int().min(1).max(200).default(20),
  maxCellDiffs: z.number().int().min(1).max(2000).default(200),
  outputReportPath: z.string().trim().min(1).max(512).optional(),
})
export type ContainerDocDiffInput = z.input<typeof ContainerDocDiffInputSchema>

export const ContainerFactsLedgerInputSchema = z
  .object({
    projectId: z.string().trim().min(1).max(128),
    action: z.enum([
      'upsert',
      'get',
      'list',
      'delete',
      'detect_conflicts',
      'export_flat_facts',
      'upsert_requirements',
      'list_requirements',
      'delete_requirement',
      'check_requirement_coverage',
      'render_compliance_matrix',
    ]),
    ledgerPath: z.string().trim().min(1).max(512).default(DEFAULT_FACTS_LEDGER_PATH),
    facts: z.array(FactInputSchema).min(1).max(200).optional(),
    key: z.string().trim().min(1).max(128).optional(),
    keys: z.array(z.string().trim().min(1).max(128)).min(1).max(200).optional(),
    category: z.string().trim().min(1).max(64).optional(),
    authority: FactAuthoritySchema.optional(),
    query: z.string().trim().min(1).max(200).optional(),
    paths: z.array(z.string().trim().min(1).max(512)).min(1).max(50).optional(),
    outputPath: z.string().trim().min(1).max(512).default(DEFAULT_FLAT_FACTS_PATH),
    syncFlatFactsPath: z.string().trim().min(1).max(512).optional(),
    projectConfigPath: z.string().trim().min(1).max(512).optional(),
    ensureDocProjectLinked: z.boolean().default(false),
    requirementsPath: z.string().trim().min(1).max(512).default(DEFAULT_REQUIREMENTS_LEDGER_PATH),
    requirements: z.array(RequirementInputSchema).min(1).max(300).optional(),
    reqId: z.string().trim().min(1).max(128).optional(),
    reqIds: z.array(z.string().trim().min(1).max(128)).min(1).max(300).optional(),
    mandatory: z.boolean().optional(),
    reqStatus: RequirementStatusSchema.optional(),
    ownerModule: z.string().trim().min(1).max(240).optional(),
    failOnNonMandatoryGaps: z.boolean().default(false),
    mandatoryOnly: z.boolean().default(false),
    matrixTitle: z.string().trim().min(1).max(160).optional(),
    complianceMatrixOutputPath: z.string().trim().min(1).max(512).optional(),
  })
  .refine((v) => v.action !== 'upsert' || Boolean(v.facts && v.facts.length > 0), {
    message: 'facts[] is required when action is "upsert"',
  })
  .refine((v) => (v.action !== 'get' && v.action !== 'delete') || Boolean(v.key), {
    message: 'key is required when action is "get" or "delete"',
  })
  .refine((v) => v.action !== 'detect_conflicts' || Boolean(v.paths && v.paths.length > 0), {
    message: 'paths[] is required when action is "detect_conflicts"',
  })
  .refine((v) => v.action !== 'upsert_requirements' || Boolean(v.requirements && v.requirements.length > 0), {
    message: 'requirements[] is required when action is "upsert_requirements"',
  })
  .refine((v) => v.action !== 'delete_requirement' || Boolean(v.reqId), {
    message: 'reqId is required when action is "delete_requirement"',
  })
export type ContainerFactsLedgerInput = z.input<typeof ContainerFactsLedgerInputSchema>

export interface DocDiffFactsToolContext {
  workDir: string
  isolationProfileId?: string | null
  strictIsolation?: boolean
}

export interface DocDiffFactsToolDefinition {
  name: string
  description: string
  inputSchema: z.ZodType
  jsonSchema: Record<string, unknown>
  execute: (rawArgs: unknown) => Promise<unknown>
}

function toToolJsonSchema(schema: z.ZodType): Record<string, unknown> {
  return z.toJSONSchema(schema, { target: 'draft-2020-12' }) as Record<string, unknown>
}

export function createDocDiffAndFactsTools(
  ctx: DocDiffFactsToolContext,
): DocDiffFactsToolDefinition[] {
  const rawStrict = process.env.AR_WATCH_STRICT_ISOLATION?.trim().toLowerCase()
  const envStrict =
    rawStrict === '1' || rawStrict === 'true' || rawStrict === 'yes' || rawStrict === 'on'
  const sandboxOpts = {
    isolationProfileId: ctx.isolationProfileId ?? (process.env.AR_WATCH_ISOLATION_PROFILE || null),
    strictIsolation: ctx.strictIsolation ?? envStrict,
  }

  const defineTool = <T extends z.ZodType>(
    name: string,
    description: string,
    inputSchema: T,
    handler: (args: z.infer<T>) => Promise<unknown>,
  ): DocDiffFactsToolDefinition => ({
    name,
    description,
    inputSchema,
    jsonSchema: toToolJsonSchema(inputSchema),
    execute: async (rawArgs: unknown) => {
      const parsed = inputSchema.parse(rawArgs ?? {})
      return handler(parsed)
    },
  })

  return [
    defineTool(
      'container_doc_diff',
      'Run a deterministic 0-token structured cross-version document diff across `.md`/`.txt`, `.docx`, and `.xlsx` files inside the project sandbox and generate a ready-to-post Chinese 《修订对照表》 (`changelogMarkdown`). Compares Markdown/Word heading trees, bounded line/paragraph hunks, Markdown & Word table cells (`Table #N [row, col]`), and Excel sheets/cells/formulas (`Sheet!C14`), highlights critical commercial/monetary/date/percentage/SLA `numericDeltas[]`, and optionally writes the Markdown report atomically to `outputReportPath`.',
      ContainerDocDiffInputSchema,
      async (args) => {
        const sandboxDir = getProjectSandboxDir(ctx.workDir, args.projectId, sandboxOpts)
        return runSandboxDocDiff({
          sandboxDir,
          beforePath: args.beforePath,
          afterPath: args.afterPath,
          format: args.format,
          maxHunks: args.maxHunks,
          maxCellDiffs: args.maxCellDiffs,
          outputReportPath: args.outputReportPath,
        })
      },
    ),

    defineTool(
      'container_facts_ledger',
      'Manage the provenance-backed Project Facts Ledger (`facts-ledger.json`) inside the project sandbox as the Single Source of Truth feeding `container_doc_assemble` (`{{fact.*}}` via `factsFiles`) and `container_doc_ci_run` (`numeric_consistency`). Supports actions: `upsert` (atomic batch add/update with bounded 10-revision value history and optional `syncFlatFactsPath`), `get` / `list` (filter by key, keys, category, authority, or substring query), `delete`, `detect_conflicts` (scans `.md`, `.txt`, `.docx`, `.xlsx` files against canonical keys/labels/aliases to catch contradictory numbers, amounts, dates, or SLAs), and `export_flat_facts` (writes clean `{ [key]: value }` JSON to `facts.json` and checks/links `doc-project.json` compatibility).',
      ContainerFactsLedgerInputSchema,
      async (args) => {
        const sandboxDir = getProjectSandboxDir(ctx.workDir, args.projectId, sandboxOpts)
        return runSandboxFactsLedger({
          sandboxDir,
          action: args.action,
          ledgerPath: args.ledgerPath,
          facts: args.facts,
          key: args.key,
          keys: args.keys,
          category: args.category,
          authority: args.authority,
          query: args.query,
          paths: args.paths,
          outputPath: args.outputPath,
          syncFlatFactsPath: args.syncFlatFactsPath,
          projectConfigPath: args.projectConfigPath,
          ensureDocProjectLinked: args.ensureDocProjectLinked,
          requirementsPath: args.requirementsPath,
          requirements: args.requirements,
          reqId: args.reqId,
          reqIds: args.reqIds,
          mandatory: args.mandatory,
          reqStatus: args.reqStatus,
          ownerModule: args.ownerModule,
          failOnNonMandatoryGaps: args.failOnNonMandatoryGaps,
          mandatoryOnly: args.mandatoryOnly,
          matrixTitle: args.matrixTitle,
          complianceMatrixOutputPath: args.complianceMatrixOutputPath,
        })
      },
    ),
  ]
}
