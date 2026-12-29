// Native Platform Document Engineering & Quality Hard-Check MCP Tools:
// - `container_doc_lint`: 0-token domain-neutral static linter (unresolved placeholders,
//   adjacent-item entity/system-name repetition, adjacent N-gram semantic duplication, plus
//   optional project/persona `forbiddenTerms`, `allowedTerms` exemptions, and glossary variants).
// - `container_xlsx_preserve_sheets`: OOXML lossless untouched-sheet restoration & parity verification.
// - `container_doc_assemble`: Layer 3 deterministic modular document assembler (stitches modular sources
//   from optional `doc-project.json` or explicit `sources[]`, resolves `ref://vault/<id>` citations via
//   `vault-links.json`, interpolates `{{fact.*}}`, and emits build manifest + SHA-256 lineage).
// - `container_doc_ci_run`: Layer 4 declarative project-level Document CI runner (`.docci.json` / `.doc-ci.json`,
//   composable rules with zero heavy global blacklist: `no_duplicate_blocks`, `required_sections`,
//   `terminology_consistency`, `numeric_consistency`, `no_placeholder_tokens`, `vault_ref_integrity`,
//   `audience_persona_check`, `custom_regex`).
// - `container_doc_diagram`: Zero-external-dep deterministic SVG + Mermaid visual distillation engine
//   supporting 4 Chinese business/proposal diagram types (`flowchart`, `gantt`, `matrix`, `org_roadmap`)
//   with CJK-safe typography measurement & wrapping and color-blind-safe executive palettes.
// Modular extension spread into `createBridgeTools` (`BRIDGE_MCP_TOOL_COUNT: 55 -> 56`).
import { z } from 'zod'
import { runSandboxDocAssemble } from './doc-assembler.ts'
import { runSandboxDocCi } from './doc-ci.ts'
import {
  DiagramPaletteNameSchema,
  DiagramSpecSchema,
  runSandboxDocDiagram,
} from './doc-diagram.ts'
import {
  DocCitationStyleSchema,
  DocCiRuleConfigSchema,
  DocDataSourceSchema,
  DocSourceEntrySchema,
} from './doc-engineering-types.ts'
import { runSandboxDocLint } from './doc-linter.ts'
import { getProjectSandboxDir } from './sandbox.ts'
import { runSandboxXlsxPreserveSheets } from './xlsx-ooxml-preserve.ts'

export * from './doc-engineering-types.ts'
export * from './doc-assembler.ts'
export * from './doc-ci.ts'
export * from './doc-diagram.ts'

export const GlossaryTermInputSchema = z.object({
  canonical: z.string().trim().min(1).max(120),
  aliases: z.array(z.string().trim().min(1).max(120)).max(50).optional(),
  forbiddenVariants: z.array(z.string().trim().min(1).max(120)).max(50).optional(),
})

export const ContainerDocLintInputSchema = z.object({
  projectId: z.string().trim().min(1).max(128),
  paths: z.array(z.string().trim().min(1).max(512)).min(1).max(50),
  glossaryTerms: z.array(GlossaryTermInputSchema).max(200).optional(),
  glossaryPath: z.string().trim().min(1).max(512).optional(),
  forbiddenTerms: z.array(z.string().trim().min(1).max(120)).max(200).optional(),
  allowedTerms: z.array(z.string().trim().min(1).max(120)).max(200).optional(),
  ngramSize: z.number().int().min(2).max(6).default(3),
  ngramThreshold: z.number().min(0.1).max(0.99).optional(),
  entityOverlapMin: z.number().int().min(2).max(20).optional(),
  checkPlaceholders: z.boolean().default(true),
  strict: z.boolean().default(false),
  checkRequirements: z.boolean().optional(),
  requirementsPath: z.string().trim().min(1).max(512).optional(),
  failOnNonMandatoryGaps: z.boolean().default(false),
  checkFactsConflicts: z.boolean().optional(),
  ledgerPath: z.string().trim().min(1).max(512).optional(),
  emitComplianceMatrix: z.boolean().default(false),
  complianceMatrixOutputPath: z.string().trim().min(1).max(512).optional(),
})
export type ContainerDocLintInput = z.input<typeof ContainerDocLintInputSchema>

export const ContainerXlsxPreserveSheetsInputSchema = z
  .object({
    projectId: z.string().trim().min(1).max(128),
    mode: z.enum(['restore', 'verify']),
    originalPath: z.string().trim().min(1).max(512),
    editedPath: z.string().trim().min(1).max(512),
    outputPath: z.string().trim().min(1).max(512).optional(),
    preserveSheets: z.array(z.string().trim().min(1).max(128)).max(100).optional(),
    modifiedSheets: z.array(z.string().trim().min(1).max(128)).max(100).optional(),
    verifyAfterRestore: z.boolean().default(true),
  })
  .refine((v) => v.mode !== 'restore' || Boolean(v.outputPath), {
    message: 'outputPath is required when mode is "restore"',
  })
  .refine((v) => !(v.preserveSheets?.length && v.modifiedSheets?.length), {
    message: 'Specify either preserveSheets OR modifiedSheets, not both',
  })
export type ContainerXlsxPreserveSheetsInput = z.input<typeof ContainerXlsxPreserveSheetsInputSchema>

export const ContainerDocAssembleInputSchema = z.object({
  projectId: z.string().trim().min(1).max(128),
  projectConfigPath: z.string().trim().min(1).max(512).optional(),
  vaultLinksPath: z.string().trim().min(1).max(512).optional(),
  sources: z.array(DocSourceEntrySchema).min(1).max(200).optional(),
  title: z.string().trim().min(1).max(240).optional(),
  outputPath: z.string().trim().min(1).max(512).optional(),
  manifestPath: z.string().trim().min(1).max(512).optional(),
  writeManifest: z.boolean().default(true),
  citationStyle: DocCitationStyleSchema.default('inline'),
  extraFacts: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).optional(),
  includeFrontHeader: z.boolean().default(true),
  failOnMissingVaultRef: z.boolean().default(true),
  failOnDraftVaultRef: z.boolean().default(false),
  failOnUnresolvedFact: z.boolean().default(false),
  failOnMissingDiagram: z.boolean().default(true),
  failOnUnresolvedData: z.boolean().default(false),
  dataFiles: z.array(z.string().trim().min(1).max(512)).max(50).optional(),
  dataSources: z.array(DocDataSourceSchema).max(30).optional(),
  requirementsPath: z.string().trim().min(1).max(512).optional(),
  complianceMatrixOutputPath: z.string().trim().min(1).max(512).optional(),
})
export type ContainerDocAssembleInput = z.input<typeof ContainerDocAssembleInputSchema>

export const ContainerDocDiagramInputSchema = z
  .object({
    projectId: z.string().trim().min(1).max(128),
    specPath: z.string().trim().min(1).max(512).optional(),
    spec: DiagramSpecSchema.optional(),
    outputSvgPath: z.string().trim().min(1).max(512).optional(),
    outputMermaidPath: z.string().trim().min(1).max(512).optional(),
    writeMermaid: z.boolean().default(true),
    writeSpecPath: z.string().trim().min(1).max(512).optional(),
    palette: DiagramPaletteNameSchema.optional(),
  })
  .refine((v) => Boolean(v.specPath || v.spec), {
    message: 'Either specPath or inline spec must be provided',
  })
export type ContainerDocDiagramInput = z.input<typeof ContainerDocDiagramInputSchema>

export const ContainerDocCiRunInputSchema = z.object({
  projectId: z.string().trim().min(1).max(128),
  configPath: z.string().trim().min(1).max(512).optional(),
  paths: z.array(z.string().trim().min(1).max(512)).min(1).max(50).optional(),
  rules: z.array(DocCiRuleConfigSchema).max(100).optional(),
  failOnWarn: z.boolean().default(false),
  initBaseline: z.boolean().default(false),
  requirementsPath: z.string().trim().min(1).max(512).optional(),
  ledgerPath: z.string().trim().min(1).max(512).optional(),
  failOnNonMandatoryGaps: z.boolean().default(false),
  emitComplianceMatrix: z.boolean().default(true),
  complianceMatrixOutputPath: z.string().trim().min(1).max(512).optional(),
})
export type ContainerDocCiRunInput = z.input<typeof ContainerDocCiRunInputSchema>

export interface DocQualityToolContext {
  workDir: string
  isolationProfileId?: string | null
  strictIsolation?: boolean
}

export interface DocQualityToolDefinition {
  name: string
  description: string
  inputSchema: z.ZodType
  jsonSchema: Record<string, unknown>
  execute: (rawArgs: unknown) => Promise<unknown>
}

function toToolJsonSchema(schema: z.ZodType): Record<string, unknown> {
  return z.toJSONSchema(schema, { target: 'draft-2020-12' }) as Record<string, unknown>
}

export function createDocQualityTools(ctx: DocQualityToolContext): DocQualityToolDefinition[] {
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
  ): DocQualityToolDefinition => ({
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
      'container_doc_lint',
      'Run deterministic 0-token domain-neutral structural quality checks over arbitrary Markdown/text files or directories inside the project sandbox (works with any folder layout; auto-loads optional `<sandboxDir>/.doc-ci.json` or `.docci.json` overridden by explicit args). Platform defaults run only structural checks (unresolved placeholders TODO/TBD/FIXME/{{...}}, adjacent-entry entity/system-name repetition, and high N-gram semantic duplication) with zero hardcoded word bans; optional `forbiddenTerms` (minus `allowedTerms`) and glossary variants are enforced when supplied via `.docci.json`/`.doc-ci.json`, Persona/Vault presets, or tool arguments.',
      ContainerDocLintInputSchema,
      async (args) => {
        const sandboxDir = getProjectSandboxDir(ctx.workDir, args.projectId, sandboxOpts)
        return runSandboxDocLint({
          sandboxDir,
          paths: args.paths,
          glossaryTerms: args.glossaryTerms,
          glossaryPath: args.glossaryPath,
          forbiddenTerms: args.forbiddenTerms,
          allowedTerms: args.allowedTerms,
          ngramSize: args.ngramSize,
          ngramThreshold: args.ngramThreshold,
          entityOverlapMin: args.entityOverlapMin,
          checkPlaceholders: args.checkPlaceholders,
          strict: args.strict,
          checkRequirements: args.checkRequirements,
          requirementsPath: args.requirementsPath,
          failOnNonMandatoryGaps: args.failOnNonMandatoryGaps,
          checkFactsConflicts: args.checkFactsConflicts,
          ledgerPath: args.ledgerPath,
          emitComplianceMatrix: args.emitComplianceMatrix,
          complianceMatrixOutputPath: args.complianceMatrixOutputPath,
        })
      },
    ),

    defineTool(
      'container_xlsx_preserve_sheets',
      'Losslessly restore or verify untouched Excel (.xlsx) template sheets at the OOXML level inside the project sandbox (zero Python dependency; auto-loads optional `preserveXlsxSheets` from `<sandboxDir>/.doc-ci.json` or `.docci.json` when sheet args are omitted). Prevents openpyxl save corruption by keeping untouched sheet XMLs, non-master merged-cell style/fill/border indices, `<dataValidations>` dropdowns, `<sheetProtection>`, and original styles/sharedStrings 100% byte-for-byte intact while cleanly splicing modified sheets (also auto-restoring wiped `<dataValidations>` and warning on rows with `ht > 409` or oversized wrapped text risking Excel 409pt truncation). Use mode="restore" (with preserveSheets or modifiedSheets) or mode="verify" for 100% parity proof.',
      ContainerXlsxPreserveSheetsInputSchema,
      async (args) => {
        const sandboxDir = getProjectSandboxDir(ctx.workDir, args.projectId, sandboxOpts)
        return runSandboxXlsxPreserveSheets({
          sandboxDir,
          mode: args.mode,
          originalPath: args.originalPath,
          editedPath: args.editedPath,
          outputPath: args.outputPath,
          preserveSheets: args.preserveSheets,
          modifiedSheets: args.modifiedSheets,
          verifyAfterRestore: args.verifyAfterRestore,
        })
      },
    ),

    defineTool(
      'container_doc_assemble',
      'Deterministically assemble modular Markdown/text sources inside the project sandbox into a single cohesive deliverable with SHA-256 build lineage & line source map (zero throwaway scripts, zero forced folder schema). Reads optional `doc-project.json` (or explicit `sources[]`), interpolates shared `{{fact.*}}` values, resolves read-only Personal Vault citations (`ref://vault/<id>`) against `vault-links.json` (tracking dangling refs & internal_draft authority warnings), and writes the assembled file + optional `.manifest.json`.',
      ContainerDocAssembleInputSchema,
      async (args) => {
        const sandboxDir = getProjectSandboxDir(ctx.workDir, args.projectId, sandboxOpts)
        return runSandboxDocAssemble({
          sandboxDir,
          projectConfigPath: args.projectConfigPath,
          vaultLinksPath: args.vaultLinksPath,
          sources: args.sources,
          title: args.title,
          outputPath: args.outputPath,
          manifestPath: args.manifestPath,
          writeManifest: args.writeManifest,
          citationStyle: args.citationStyle,
          extraFacts: args.extraFacts,
          includeFrontHeader: args.includeFrontHeader,
          failOnMissingVaultRef: args.failOnMissingVaultRef,
          failOnDraftVaultRef: args.failOnDraftVaultRef,
          failOnUnresolvedFact: args.failOnUnresolvedFact,
          failOnMissingDiagram: args.failOnMissingDiagram,
          failOnUnresolvedData: args.failOnUnresolvedData,
          dataFiles: args.dataFiles,
          dataSources: args.dataSources,
          requirementsPath: args.requirementsPath,
          complianceMatrixOutputPath: args.complianceMatrixOutputPath,
        })
      },
    ),

    defineTool(
      'container_doc_ci_run',
      'Run the declarative project-level Document CI rule suite (`.docci.json`, backward-compatible with `.doc-ci.json`) deterministically with zero heavy platform blacklists. Supports composable opt-in rules: `no_duplicate_blocks`, `required_sections`, `terminology_consistency`, `numeric_consistency`, `no_placeholder_tokens`, `vault_ref_integrity`, `audience_persona_check`, and `custom_regex`. Set `initBaseline: true` to atomically bootstrap a clean zero-blacklist starter `.docci.json` (`no_placeholder_tokens`, `no_duplicate_blocks`, `numeric_consistency`, `vault_ref_integrity`) if none exists yet (never overwrites an existing config). Returns structured `error`/`warn` findings used by the pre-publish gate.',
      ContainerDocCiRunInputSchema,
      async (args) => {
        const sandboxDir = getProjectSandboxDir(ctx.workDir, args.projectId, sandboxOpts)
        return runSandboxDocCi({
          sandboxDir,
          configPath: args.configPath,
          paths: args.paths,
          rulesOverride: args.rules,
          failOnWarn: args.failOnWarn,
          initBaseline: args.initBaseline,
          requirementsPath: args.requirementsPath,
          ledgerPath: args.ledgerPath,
          failOnNonMandatoryGaps: args.failOnNonMandatoryGaps,
          emitComplianceMatrix: args.emitComplianceMatrix,
          complianceMatrixOutputPath: args.complianceMatrixOutputPath,
        })
      },
    ),

    defineTool(
      'container_doc_diagram',
      'Deterministically render a declarative JSON diagram spec (`flowchart`, `gantt`, `matrix`, or `org_roadmap`) into a crisp standalone `.svg` + editable companion `.mmd` Mermaid file inside the project sandbox (zero Python/matplotlib dependency). Uses accurate full-width CJK vs half-width character measurement, automatic multi-line text wrapping, explicit CJK font fallback stack, color-blind-safe executive palettes (`executive_blue`, `slate_editorial`, `emerald_ops`, `warm_proposal`), and XML escaping so Chinese labels never overlap or clip. Can load from `specPath` or accept an inline `spec` (optionally persisting `writeSpecPath` for `{{diagram:...}}` embedding in `container_doc_assemble`).',
      ContainerDocDiagramInputSchema,
      async (args) => {
        const sandboxDir = getProjectSandboxDir(ctx.workDir, args.projectId, sandboxOpts)
        return runSandboxDocDiagram({
          sandboxDir,
          specPath: args.specPath,
          spec: args.spec,
          outputSvgPath: args.outputSvgPath,
          outputMermaidPath: args.outputMermaidPath,
          writeMermaid: args.writeMermaid,
          writeSpecPath: args.writeSpecPath,
          palette: args.palette,
        })
      },
    ),
  ]
}
