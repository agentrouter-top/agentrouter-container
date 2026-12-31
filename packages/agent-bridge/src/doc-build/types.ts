// Shared Zod schemas, AST types, preset tokens, and result interfaces for
// the Zero-Python Deterministic Markdown + SVG -> Enterprise `.docx` Compiler (`doc-build`).
import { z } from 'zod'

export const DOC_BUILD_PRESETS = ['corporate_blue', 'gov_formal', 'clean_modern'] as const
export type DocBuildPreset = (typeof DOC_BUILD_PRESETS)[number]
export const DocBuildPresetSchema = z.enum(DOC_BUILD_PRESETS)

export const CALLOUT_KINDS = ['note', 'important', 'summary', 'tip', 'warning', 'caution'] as const
export type CalloutKind = (typeof CALLOUT_KINDS)[number]

export const DocBuildCoverSchema = z.object({
  title: z.string().trim().min(1).max(300).optional(),
  subtitle: z.string().trim().max(300).optional(),
  organization: z.string().trim().max(200).optional(),
  author: z.string().trim().max(120).optional(),
  date: z.string().trim().max(80).optional(),
  version: z.string().trim().max(80).optional(),
  documentNo: z.string().trim().max(120).optional(),
})
export type DocBuildCover = z.infer<typeof DocBuildCoverSchema>

export const DocBuildHeaderFooterSchema = z.object({
  headerText: z.string().trim().max(200).optional(),
  footerText: z.string().trim().max(200).optional(),
  showPageNumbers: z.boolean().default(true),
  differentFirstPage: z.boolean().default(true),
})
export type DocBuildHeaderFooter = z.input<typeof DocBuildHeaderFooterSchema>

export const DocBuildOptionsSchema = z.object({
  sourcePath: z.string().trim().min(1).max(512).optional(),
  markdown: z.string().max(4_000_000).optional(),
  projectConfigPath: z.string().trim().min(1).max(512).optional(),
  assembleFirst: z.boolean().default(false),
  outputPath: z.string().trim().min(1).max(512),
  preset: DocBuildPresetSchema.default('corporate_blue'),
  title: z.string().trim().min(1).max(300).optional(),
  cover: z.union([z.boolean(), DocBuildCoverSchema]).optional(),
  includeToc: z.boolean().default(false),
  tocTitle: z.string().trim().min(1).max(80).default('目录'),
  hrAsPageBreak: z.boolean().default(false),
  headerFooter: DocBuildHeaderFooterSchema.optional(),
  referenceTemplatePath: z.string().trim().min(1).max(512).optional(),
})
export type DocBuildOptionsInput = z.input<typeof DocBuildOptionsSchema>
export type DocBuildOptionsParsed = z.infer<typeof DocBuildOptionsSchema>

export interface RunSandboxDocBuildInput extends DocBuildOptionsInput {
  sandboxDir: string
}

// ---------------------------------------------------------------------------
// Deterministic Markdown AST
// ---------------------------------------------------------------------------

export interface InlineTextRun {
  kind: 'text'
  text: string
  bold?: boolean
  italic?: boolean
  strike?: boolean
  code?: boolean
}

export interface InlineLinkRun {
  kind: 'link'
  text: string
  url: string
  bold?: boolean
  italic?: boolean
  strike?: boolean
}

export interface InlineBreakRun {
  kind: 'break'
}

export type InlineRun = InlineTextRun | InlineLinkRun | InlineBreakRun

export type TableAlign = 'left' | 'center' | 'right'

export interface MarkdownHeadingBlock {
  kind: 'heading'
  level: 1 | 2 | 3 | 4
  text: string
  runs: InlineRun[]
}

export interface MarkdownParagraphBlock {
  kind: 'paragraph'
  runs: InlineRun[]
}

export interface MarkdownTableBlock {
  kind: 'table'
  alignments: TableAlign[]
  headers: InlineRun[][]
  rows: InlineRun[][][]
}

export interface MarkdownListItem {
  level: 0 | 1 | 2
  ordered?: boolean
  task?: { checked: boolean }
  runs: InlineRun[]
}

export interface MarkdownListBlock {
  kind: 'list'
  ordered: boolean
  start?: number
  items: MarkdownListItem[]
}

export interface MarkdownBlockquoteBlock {
  kind: 'blockquote'
  paragraphs: InlineRun[][]
}

export interface MarkdownCalloutBlock {
  kind: 'callout'
  calloutType: CalloutKind
  title?: string
  titleRuns?: InlineRun[]
  paragraphs: InlineRun[][]
}

export interface MarkdownDividerBlock {
  kind: 'divider'
}

export interface MarkdownCodeBlock {
  kind: 'code'
  language: string
  code: string
}

export interface MarkdownPageBreakBlock {
  kind: 'pagebreak'
}

export interface MarkdownImageBlock {
  kind: 'image'
  alt: string
  src: string
}

export type MarkdownBlock =
  | MarkdownHeadingBlock
  | MarkdownParagraphBlock
  | MarkdownTableBlock
  | MarkdownListBlock
  | MarkdownBlockquoteBlock
  | MarkdownCalloutBlock
  | MarkdownDividerBlock
  | MarkdownCodeBlock
  | MarkdownPageBreakBlock
  | MarkdownImageBlock

export interface FrontmatterMeta {
  title?: string
  subtitle?: string
  organization?: string
  author?: string
  date?: string
  version?: string
  documentNo?: string
  headerText?: string
  footerText?: string
}

export interface ParsedMarkdownDoc {
  frontmatter: FrontmatterMeta
  blocks: MarkdownBlock[]
}

// ---------------------------------------------------------------------------
// Layout, Media, Stats & Build Output
// ---------------------------------------------------------------------------

export interface PageLayoutConfig {
  widthTwips: number
  heightTwips: number
  topTwips: number
  bottomTwips: number
  leftTwips: number
  rightTwips: number
  headerTwips: number
  footerTwips: number
  orient?: 'portrait' | 'landscape'
}

export interface DocBuildStats {
  headings: number
  paragraphs: number
  tables: number
  lists: number
  blockquotes: number
  codeBlocks: number
  diagrams: number
  pageBreaks: number
}

export interface EmbeddedMediaRecord {
  sourcePath: string
  archivePath: string
  relId: string
  format: 'svg' | 'png' | 'jpeg'
  widthPx: number
  heightPx: number
  widthEmu: number
  heightEmu: number
  caption: string
}

export interface DocBuildResult {
  built: true
  outputPath: string
  sha256: string
  bytes: number
  preset: DocBuildPreset
  assembledFrom: string | null
  referenceTemplateUsed: string | null
  stats: DocBuildStats
  embeddedMedia: EmbeddedMediaRecord[]
  warnings: string[]
  nextRecommendedTool: 'container_office_render_verify'
}
