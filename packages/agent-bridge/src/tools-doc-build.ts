// Native Platform Zero-Python Markdown + SVG -> Enterprise `.docx` Compiler MCP Tool:
// - `container_doc_build`: Deterministically compiles Markdown (inline, sandbox `.md`, or
//   auto-assembled `doc-project.json`) + local SVG/PNG/JPEG diagrams into a standards-compliant
//   OOXML `.docx` with CJK-first enterprise presets (`corporate_blue`, `gov_formal`, `clean_modern`),
//   optional cover page, native TOC field + preview, running headers/footers (`PAGE`/`NUMPAGES`),
//   styled tables (`tblHeader`/`cantSplit`), and optional reference `.docx` template inheritance.
// Modular extension spread into `createBridgeTools` (`BRIDGE_MCP_TOOL_COUNT: 63 -> 64`).
import { z } from 'zod'
import { DocBuildOptionsSchema, runSandboxDocBuild } from './doc-build/index.ts'
import { getProjectSandboxDir } from './sandbox.ts'

export * from './doc-build/index.ts'

export const ContainerDocBuildInputSchema = DocBuildOptionsSchema.extend({
  projectId: z.string().trim().min(1).max(128),
})
export type ContainerDocBuildInput = z.input<typeof ContainerDocBuildInputSchema>

export interface DocBuildToolContext {
  workDir: string
  isolationProfileId?: string | null
  strictIsolation?: boolean
}

export interface DocBuildToolDefinition {
  name: string
  description: string
  inputSchema: z.ZodType
  jsonSchema: Record<string, unknown>
  execute: (rawArgs: unknown) => Promise<unknown>
}

function toToolJsonSchema(schema: z.ZodType): Record<string, unknown> {
  return z.toJSONSchema(schema, { target: 'draft-2020-12' }) as Record<string, unknown>
}

export function createDocBuildTools(ctx: DocBuildToolContext): DocBuildToolDefinition[] {
  const rawStrict = process.env.AR_WATCH_STRICT_ISOLATION?.trim().toLowerCase()
  const envStrict =
    rawStrict === '1' || rawStrict === 'true' || rawStrict === 'yes' || rawStrict === 'on'
  const sandboxOpts = {
    isolationProfileId: ctx.isolationProfileId ?? (process.env.AR_WATCH_ISOLATION_PROFILE || null),
    strictIsolation: ctx.strictIsolation ?? envStrict,
  }

  return [
    {
      name: 'container_doc_build',
      description:
        'Zero-Python deterministic Markdown + SVG/PNG/JPEG -> enterprise Word (.docx) compiler inside the project sandbox. Compiles inline Markdown, a sandbox `.md` file, or an assembled `doc-project.json` (`assembleFirst: true`) into a valid OOXML `.docx` with CJK-first typography presets (`corporate_blue`, `gov_formal`, `clean_modern`), optional cover page, native Word TOC field + static heading preview, H1–H4 outlineLvl/keepNext headings, rich inline formatting & hyperlinks, CJK-proportioned tables with repeating header rows, multi-level lists, blockquotes, monospace code blocks, running headers/footers (`PAGE`/`NUMPAGES`), native Office SVG + PNG fallback diagram embedding, and optional reference `.docx` template margin/header/footer/theme inheritance. Follow up with `container_office_render_verify` to visually verify rendered pages.',
      inputSchema: ContainerDocBuildInputSchema,
      jsonSchema: toToolJsonSchema(ContainerDocBuildInputSchema),
      execute: async (rawArgs: unknown) => {
        const args = ContainerDocBuildInputSchema.parse(rawArgs ?? {})
        const sandboxDir = getProjectSandboxDir(ctx.workDir, args.projectId, sandboxOpts)
        return runSandboxDocBuild({
          sandboxDir,
          sourcePath: args.sourcePath,
          markdown: args.markdown,
          projectConfigPath: args.projectConfigPath,
          assembleFirst: args.assembleFirst,
          outputPath: args.outputPath,
          preset: args.preset,
          title: args.title,
          cover: args.cover,
          includeToc: args.includeToc,
          tocTitle: args.tocTitle,
          hrAsPageBreak: args.hrAsPageBreak,
          headerFooter: args.headerFooter,
          referenceTemplatePath: args.referenceTemplatePath,
        })
      },
    },
  ]
}
