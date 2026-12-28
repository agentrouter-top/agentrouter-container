// Native Platform Zero-Python Office & PDF Extraction + Lossless DOCX Patching MCP Tools:
// - `container_office_extract`: Pure-TypeScript paginated extractor for `.docx`, `.xlsx`, `.pptx`,
//   and `.pdf` inside the project sandbox (context-budget guarded, zero Python dependencies).
// - `container_docx_patch`: Pure-TypeScript OOXML lossless `.docx` template patcher & parity
//   verifier (split-run placeholder coalescing, header/footer support, surgical table cell updates
//   & style-cloned row appending, 100% byte-identical untouched ZIP entry preservation).
// Modular extension spread into `createBridgeTools` (`BRIDGE_MCP_TOOL_COUNT: +2`).
import { z } from 'zod'
import { runSandboxDocxPatch } from './docx-patch/index.ts'
import {
  DEFAULT_MAX_CHARS,
  MAX_ALLOWED_CHARS,
  MIN_MAX_CHARS,
  runSandboxOfficeExtract,
} from './office-extract/index.ts'
import { getProjectSandboxDir } from './sandbox.ts'

export * from './office-extract/index.ts'
export * from './docx-patch/index.ts'

export const ContainerOfficeExtractInputSchema = z.object({
  projectId: z.string().trim().min(1).max(128),
  filePath: z.string().trim().min(1).max(512),
  format: z.enum(['docx', 'xlsx', 'pptx', 'pdf']).optional(),
  outlineOnly: z.boolean().default(false),
  maxChars: z.number().int().min(MIN_MAX_CHARS).max(MAX_ALLOWED_CHARS).default(DEFAULT_MAX_CHARS),
  // DOCX pagination
  startIndex: z.number().int().min(0).max(100_000).optional(),
  limit: z.number().int().min(1).max(500).optional(),
  maxTableRows: z.number().int().min(1).max(500).optional(),
  includeComments: z.boolean().default(true),
  includeHeadersFooters: z.boolean().default(true),
  // XLSX pagination
  sheets: z.array(z.string().trim().min(1).max(128)).max(100).optional(),
  rowStart: z.number().int().min(1).max(1_000_000).optional(),
  rowLimit: z.number().int().min(1).max(500).optional(),
  maxCols: z.number().int().min(1).max(200).optional(),
  includeFormulas: z.boolean().default(true),
  // PPTX pagination
  slideStart: z.number().int().min(1).max(10_000).optional(),
  slideEnd: z.number().int().min(1).max(10_000).optional(),
  // PDF pagination
  pageStart: z.number().int().min(1).max(100_000).optional(),
  pageEnd: z.number().int().min(1).max(100_000).optional(),
})
export type ContainerOfficeExtractInput = z.input<typeof ContainerOfficeExtractInputSchema>

export const DocxCellUpdateInputSchema = z.object({
  row: z.number().int().min(0).max(100_000),
  col: z.number().int().min(0).max(1_000),
  text: z.string().max(100_000),
})

export const DocxTablePatchInputSchema = z
  .object({
    tableIndex: z.number().int().min(0).max(10_000).optional(),
    anchorText: z.string().trim().min(1).max(256).optional(),
    cellUpdates: z.array(DocxCellUpdateInputSchema).max(500).optional(),
    appendRows: z.array(z.array(z.string().max(50_000)).max(200)).max(500).optional(),
  })
  .refine((v) => v.tableIndex !== undefined || Boolean(v.anchorText), {
    message: 'Each tablePatch must specify either tableIndex or anchorText',
  })

export const ContainerDocxPatchInputSchema = z
  .object({
    projectId: z.string().trim().min(1).max(128),
    mode: z.enum(['patch', 'verify']).default('patch'),
    originalPath: z.string().trim().min(1).max(512),
    outputPath: z.string().trim().min(1).max(512).optional(),
    editedPath: z.string().trim().min(1).max(512).optional(),
    replacements: z.record(z.string().min(1).max(256), z.string().max(100_000)).optional(),
    tablePatches: z.array(DocxTablePatchInputSchema).max(100).optional(),
    includeHeadersFooters: z.boolean().default(true),
    verifyAfterPatch: z.boolean().default(true),
  })
  .refine((v) => v.mode !== 'patch' || Boolean(v.outputPath), {
    message: 'outputPath is required when mode is "patch"',
  })
  .refine((v) => v.mode !== 'verify' || Boolean(v.editedPath || v.outputPath), {
    message: 'editedPath or outputPath is required when mode is "verify"',
  })
export type ContainerDocxPatchInput = z.input<typeof ContainerDocxPatchInputSchema>

export interface OfficeExtractToolContext {
  workDir: string
  isolationProfileId?: string | null
  strictIsolation?: boolean
}

export interface OfficeExtractToolDefinition {
  name: string
  description: string
  inputSchema: z.ZodType
  jsonSchema: Record<string, unknown>
  execute: (rawArgs: unknown) => Promise<unknown>
}

function toToolJsonSchema(schema: z.ZodType): Record<string, unknown> {
  return z.toJSONSchema(schema, { target: 'draft-2020-12' }) as Record<string, unknown>
}

export function createOfficeExtractTools(
  ctx: OfficeExtractToolContext,
): OfficeExtractToolDefinition[] {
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
  ): OfficeExtractToolDefinition => ({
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
      'container_office_extract',
      'Zero-Python structured, paginated extractor for .docx, .xlsx, .pptx, and .pdf files inside the project sandbox (strict context-window char budget with `maxChars`, `outlineOnly`, `truncated`, and `nextCursor`). Extracts Word outlines (English/Chinese headings + outlineLvl), paginated paragraphs, tables with merged-cell detection, review comments, headers/footers & media; Excel workbook summaries, sharedStrings/inlineStr/numbers/booleans/errors & formulas; PowerPoint ordered slides, tables, speaker notes & overflowRisk; and PDF FlateDecode/ToUnicode CJK text, bookmarks & scanned-page warnings.',
      ContainerOfficeExtractInputSchema,
      async (args) => {
        const sandboxDir = getProjectSandboxDir(ctx.workDir, args.projectId, sandboxOpts)
        return runSandboxOfficeExtract({
          sandboxDir,
          filePath: args.filePath,
          format: args.format,
          outlineOnly: args.outlineOnly,
          maxChars: args.maxChars,
          startIndex: args.startIndex,
          limit: args.limit,
          maxTableRows: args.maxTableRows,
          includeComments: args.includeComments,
          includeHeadersFooters: args.includeHeadersFooters,
          sheets: args.sheets,
          rowStart: args.rowStart,
          rowLimit: args.rowLimit,
          maxCols: args.maxCols,
          includeFormulas: args.includeFormulas,
          slideStart: args.slideStart,
          slideEnd: args.slideEnd,
          pageStart: args.pageStart,
          pageEnd: args.pageEnd,
        })
      },
    ),

    defineTool(
      'container_docx_patch',
      'Zero-Python OOXML lossless Word (.docx) template patcher & parity verifier inside the project sandbox (companion to `container_xlsx_preserve_sheets`). Coalesces split-run `{{key}}` placeholders or literal keys across `<w:r><w:t>` elements (ignoring `<w:proofErr>` / bookmarks) while preserving the first matched run `<w:rPr>` and surrounding run styles, patches headers/footers, surgically updates table cells & clones styled rows, copies all untouched ZIP entries (styles, numbering, theme, media stamps/logos, comments, rels) 100% byte-for-byte identical, writes atomically, verifies SHA-256 parity, and reports any remaining `{{...}}` placeholders.',
      ContainerDocxPatchInputSchema,
      async (args) => {
        const sandboxDir = getProjectSandboxDir(ctx.workDir, args.projectId, sandboxOpts)
        return runSandboxDocxPatch({
          sandboxDir,
          mode: args.mode,
          originalPath: args.originalPath,
          outputPath: args.outputPath,
          editedPath: args.editedPath,
          replacements: args.replacements,
          tablePatches: args.tablePatches,
          includeHeadersFooters: args.includeHeadersFooters,
          verifyAfterPatch: args.verifyAfterPatch,
        })
      },
    ),
  ]
}
