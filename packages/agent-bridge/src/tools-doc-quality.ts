// Native Platform Document Quality Hard-Check MCP Tools:
// - `container_doc_lint`: 0-token domain-neutral static linter (unresolved placeholders,
//   adjacent-item entity/system-name repetition, adjacent N-gram semantic duplication, plus
//   optional project/persona `forbiddenTerms`, `allowedTerms` exemptions, and glossary variants).
// - `container_xlsx_preserve_sheets`: OOXML lossless untouched-sheet restoration & parity verification.
// Modular extension spread into `createBridgeTools` (`BRIDGE_MCP_TOOL_COUNT: 51 -> 53`).
import { z } from 'zod'
import { runSandboxDocLint } from './doc-linter.ts'
import { getProjectSandboxDir } from './sandbox.ts'
import { runSandboxXlsxPreserveSheets } from './xlsx-ooxml-preserve.ts'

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
      'Run deterministic 0-token domain-neutral structural quality checks over arbitrary Markdown/text files or directories inside the project sandbox (works with any folder layout; auto-loads optional `<sandboxDir>/.doc-ci.json` overridden by explicit args). Platform defaults run only structural checks (unresolved placeholders TODO/TBD/FIXME/{{...}}, adjacent-entry entity/system-name repetition, and high N-gram semantic duplication) with zero hardcoded word bans; optional `forbiddenTerms` (minus `allowedTerms`) and glossary variants are enforced when supplied via `.doc-ci.json`, Persona/Vault presets, or tool arguments.',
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
        })
      },
    ),

    defineTool(
      'container_xlsx_preserve_sheets',
      'Losslessly restore or verify untouched Excel (.xlsx) template sheets at the OOXML level inside the project sandbox (zero Python dependency; auto-loads optional `preserveXlsxSheets` from `<sandboxDir>/.doc-ci.json` when sheet args are omitted). Prevents openpyxl save corruption by keeping untouched sheet XMLs, non-master merged-cell style/fill/border indices, `<dataValidations>` dropdowns, `<sheetProtection>`, and original styles/sharedStrings 100% byte-for-byte intact while cleanly splicing modified sheets (also auto-restoring wiped `<dataValidations>` and warning on rows with `ht > 409` or oversized wrapped text risking Excel 409pt truncation). Use mode="restore" (with preserveSheets or modifiedSheets) or mode="verify" for 100% parity proof.',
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
  ]
}
