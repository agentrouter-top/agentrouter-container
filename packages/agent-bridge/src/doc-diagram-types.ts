// Declarative Schemas, Color-Blind-Safe Executive Palettes & CJK-Safe Typography Engine
// for the Platform Native Document Visual Distillation & Auto-Diagramming Tool (`doc_diagram`).
// Zero external dependencies; designed for Chinese business proposals, bid responses,
// architecture blueprints, and project schedules without matplotlib/Python font-clipping bugs.
import { z } from 'zod'

export const DIAGRAM_ENGINE_VERSION = 1

export const CJK_FONT_STACK =
  '"PingFang SC", "Microsoft YaHei", "Noto Sans CJK SC", "Hiragino Sans GB", "Source Han Sans SC", -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif'

export const DiagramPaletteNameSchema = z.enum([
  'executive_blue',
  'slate_editorial',
  'emerald_ops',
  'warm_proposal',
])
export type DiagramPaletteName = z.infer<typeof DiagramPaletteNameSchema>

export const DiagramToneSchema = z.enum([
  'primary',
  'secondary',
  'accent',
  'neutral',
  'success',
  'warning',
])
export type DiagramTone = z.infer<typeof DiagramToneSchema>

const SafeNodeIdSchema = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .regex(/^[A-Za-z0-9._-]+$/, 'Node/phase id must contain only alphanumeric, dot, underscore, or hyphen characters')

// ---- Shared Base Fields ---------------------------------------------------------------------------------

const DiagramBaseFields = {
  title: z.string().trim().min(1).max(200),
  subtitle: z.string().trim().min(1).max(300).optional(),
  palette: DiagramPaletteNameSchema.default('executive_blue'),
  width: z.number().int().min(640).max(2400).optional(),
  footer: z.string().trim().min(1).max(240).optional(),
}

// ---- 1. Flowchart Spec ----------------------------------------------------------------------------------

export const FlowchartPhaseSchema = z.object({
  id: SafeNodeIdSchema,
  label: z.string().trim().min(1).max(120),
  description: z.string().trim().min(1).max(200).optional(),
  tone: DiagramToneSchema.optional(),
})
export type FlowchartPhase = z.infer<typeof FlowchartPhaseSchema>

export const FlowchartNodeSchema = z.object({
  id: SafeNodeIdSchema,
  label: z.string().trim().min(1).max(160),
  sublabel: z.string().trim().min(1).max(240).optional(),
  phase: SafeNodeIdSchema.optional(),
  shape: z.enum(['box', 'rounded', 'stadium', 'diamond', 'cylinder']).default('rounded'),
  tone: DiagramToneSchema.optional(),
  badge: z.string().trim().min(1).max(40).optional(),
})
export type FlowchartNode = z.infer<typeof FlowchartNodeSchema>

export const FlowchartEdgeSchema = z.object({
  from: SafeNodeIdSchema,
  to: SafeNodeIdSchema,
  label: z.string().trim().min(1).max(80).optional(),
  style: z.enum(['solid', 'dashed']).default('solid'),
})
export type FlowchartEdge = z.infer<typeof FlowchartEdgeSchema>

export const FlowchartDiagramSpecSchema = z
  .object({
    type: z.literal('flowchart'),
    ...DiagramBaseFields,
    direction: z.enum(['LR', 'TB']).default('LR'),
    phases: z.array(FlowchartPhaseSchema).max(12).default([]),
    nodes: z.array(FlowchartNodeSchema).min(1).max(60),
    edges: z.array(FlowchartEdgeSchema).max(120).default([]),
  })
  .superRefine((val, ctx) => {
    const nodeIds = new Set<string>()
    for (let i = 0; i < val.nodes.length; i += 1) {
      const id = val.nodes[i]!.id
      if (nodeIds.has(id)) {
        ctx.addIssue({
          code: 'custom',
          path: ['nodes', i, 'id'],
          message: `Duplicate flowchart node id: ${id}`,
        })
      }
      nodeIds.add(id)
    }
    const phaseIds = new Set<string>()
    for (let i = 0; i < val.phases.length; i += 1) {
      const id = val.phases[i]!.id
      if (phaseIds.has(id)) {
        ctx.addIssue({
          code: 'custom',
          path: ['phases', i, 'id'],
          message: `Duplicate flowchart phase id: ${id}`,
        })
      }
      phaseIds.add(id)
    }
    for (let i = 0; i < val.edges.length; i += 1) {
      const e = val.edges[i]!
      if (!nodeIds.has(e.from)) {
        ctx.addIssue({
          code: 'custom',
          path: ['edges', i, 'from'],
          message: `Flowchart edge references unknown source node: ${e.from}`,
        })
      }
      if (!nodeIds.has(e.to)) {
        ctx.addIssue({
          code: 'custom',
          path: ['edges', i, 'to'],
          message: `Flowchart edge references unknown target node: ${e.to}`,
        })
      }
    }
  })
export type FlowchartDiagramSpec = z.infer<typeof FlowchartDiagramSpecSchema>

// ---- 2. Gantt Spec --------------------------------------------------------------------------------------

const GanttPointSchema = z.union([
  z.number().finite().min(0).max(10_000),
  z
    .string()
    .trim()
    .regex(/^\d{4}-\d{2}-\d{2}$/, 'Gantt date must be ISO YYYY-MM-DD or a non-negative number'),
])

export const GanttTaskSchema = z.object({
  id: SafeNodeIdSchema.optional(),
  label: z.string().trim().min(1).max(160),
  phase: z.string().trim().min(1).max(80).optional(),
  owner: z.string().trim().min(1).max(60).optional(),
  start: GanttPointSchema,
  end: GanttPointSchema.optional(),
  duration: z.number().positive().max(10_000).optional(),
  milestone: z.boolean().default(false),
  progress: z.number().min(0).max(100).optional(),
  tone: DiagramToneSchema.optional(),
  note: z.string().trim().min(1).max(80).optional(),
})
export type GanttTask = z.infer<typeof GanttTaskSchema>

export const GanttDiagramSpecSchema = z
  .object({
    type: z.literal('gantt'),
    ...DiagramBaseFields,
    unit: z.enum(['day', 'week', 'month', 'phase']).default('week'),
    axisLabels: z.array(z.string().trim().min(1).max(32)).max(60).optional(),
    showTodayMarker: GanttPointSchema.optional(),
    tasks: z.array(GanttTaskSchema).min(1).max(50),
  })
  .superRefine((val, ctx) => {
    const firstIsDate = typeof val.tasks[0]?.start === 'string'
    for (let i = 0; i < val.tasks.length; i += 1) {
      const t = val.tasks[i]!
      const isDate = typeof t.start === 'string'
      if (isDate !== firstIsDate) {
        ctx.addIssue({
          code: 'custom',
          path: ['tasks', i, 'start'],
          message: 'Gantt tasks must use consistent start types (all ISO dates or all numbers)',
        })
      }
      if (t.end !== undefined && typeof t.end !== typeof t.start) {
        ctx.addIssue({
          code: 'custom',
          path: ['tasks', i, 'end'],
          message: 'Gantt task end must match start type (ISO date or number)',
        })
      }
      if (!t.milestone && t.end === undefined && t.duration === undefined) {
        ctx.addIssue({
          code: 'custom',
          path: ['tasks', i],
          message: `Non-milestone Gantt task "${t.label}" must provide either end or duration`,
        })
      }
    }
  })
export type GanttDiagramSpec = z.infer<typeof GanttDiagramSpecSchema>

// ---- 3. Matrix Spec -------------------------------------------------------------------------------------

export const MatrixAxisSchema = z.object({
  label: z.string().trim().min(1).max(80),
  lowLabel: z.string().trim().min(1).max(40).optional(),
  highLabel: z.string().trim().min(1).max(40).optional(),
})
export type MatrixAxis = z.infer<typeof MatrixAxisSchema>

export const MatrixCellSchema = z.object({
  id: SafeNodeIdSchema.optional(),
  title: z.string().trim().min(1).max(120),
  subtitle: z.string().trim().min(1).max(160).optional(),
  badge: z.string().trim().min(1).max(40).optional(),
  metric: z.string().trim().min(1).max(48).optional(),
  items: z.array(z.string().trim().min(1).max(200)).max(12).default([]),
  tone: DiagramToneSchema.optional(),
  row: z.number().int().min(0).max(10).optional(),
  col: z.number().int().min(0).max(5).optional(),
})
export type MatrixCell = z.infer<typeof MatrixCellSchema>

export const MatrixDiagramSpecSchema = z.object({
  type: z.literal('matrix'),
  ...DiagramBaseFields,
  layout: z.enum(['quadrant', 'grid', 'layers']).optional(),
  columns: z.number().int().min(1).max(6).optional(),
  xAxis: MatrixAxisSchema.optional(),
  yAxis: MatrixAxisSchema.optional(),
  cells: z.array(MatrixCellSchema).min(1).max(24),
})
export type MatrixDiagramSpec = z.infer<typeof MatrixDiagramSpecSchema>

// ---- 4. Org / Roadmap Spec ------------------------------------------------------------------------------

export interface OrgTreeNode {
  id?: string
  label: string
  sublabel?: string
  badge?: string
  tone?: DiagramTone
  children?: OrgTreeNode[]
}

export const OrgTreeNodeSchema: z.ZodType<OrgTreeNode> = z.lazy(() =>
  z.object({
    id: SafeNodeIdSchema.optional(),
    label: z.string().trim().min(1).max(140),
    sublabel: z.string().trim().min(1).max(200).optional(),
    badge: z.string().trim().min(1).max(40).optional(),
    tone: DiagramToneSchema.optional(),
    children: z.array(OrgTreeNodeSchema).max(16).optional(),
  }),
)

export const RoadmapMilestoneSchema = z.object({
  label: z.string().trim().min(1).max(140),
  detail: z.string().trim().min(1).max(200).optional(),
  tag: z.string().trim().min(1).max(40).optional(),
})
export type RoadmapMilestone = z.infer<typeof RoadmapMilestoneSchema>

export const RoadmapPhaseSchema = z.object({
  id: SafeNodeIdSchema.optional(),
  period: z.string().trim().min(1).max(60),
  title: z.string().trim().min(1).max(120),
  summary: z.string().trim().min(1).max(200).optional(),
  tone: DiagramToneSchema.optional(),
  milestones: z.array(RoadmapMilestoneSchema).min(1).max(10),
})
export type RoadmapPhase = z.infer<typeof RoadmapPhaseSchema>

function measureTreeDepthAndCount(
  node: OrgTreeNode,
  depth = 1,
): { maxDepth: number; count: number } {
  let maxDepth = depth
  let count = 1
  for (const child of node.children ?? []) {
    const sub = measureTreeDepthAndCount(child, depth + 1)
    if (sub.maxDepth > maxDepth) maxDepth = sub.maxDepth
    count += sub.count
  }
  return { maxDepth, count }
}

export const OrgRoadmapDiagramSpecSchema = z
  .object({
    type: z.literal('org_roadmap'),
    ...DiagramBaseFields,
    variant: z.enum(['tree', 'roadmap']).optional(),
    root: OrgTreeNodeSchema.optional(),
    phases: z.array(RoadmapPhaseSchema).min(1).max(8).optional(),
  })
  .superRefine((val, ctx) => {
    const resolvedVariant = val.variant ?? (val.phases && val.phases.length > 0 ? 'roadmap' : 'tree')
    if (resolvedVariant === 'tree') {
      if (!val.root) {
        ctx.addIssue({
          code: 'custom',
          path: ['root'],
          message: 'org_roadmap with variant="tree" requires a root node',
        })
      } else {
        const stats = measureTreeDepthAndCount(val.root)
        if (stats.maxDepth > 6) {
          ctx.addIssue({
            code: 'custom',
            path: ['root'],
            message: `org_roadmap tree depth (${stats.maxDepth}) exceeds maximum of 6 levels`,
          })
        }
        if (stats.count > 80) {
          ctx.addIssue({
            code: 'custom',
            path: ['root'],
            message: `org_roadmap tree node count (${stats.count}) exceeds maximum of 80 nodes`,
          })
        }
      }
    } else if (!val.phases || val.phases.length === 0) {
      ctx.addIssue({
        code: 'custom',
        path: ['phases'],
        message: 'org_roadmap with variant="roadmap" requires at least 1 phase',
      })
    }
  })
export type OrgRoadmapDiagramSpec = z.infer<typeof OrgRoadmapDiagramSpecSchema>

export const DiagramSpecSchema = z.discriminatedUnion('type', [
  FlowchartDiagramSpecSchema,
  GanttDiagramSpecSchema,
  MatrixDiagramSpecSchema,
  OrgRoadmapDiagramSpecSchema,
])
export type DiagramSpec = z.infer<typeof DiagramSpecSchema>
export type DiagramSpecInput = z.input<typeof DiagramSpecSchema>

export { DIAGRAM_PALETTES, type DiagramPalette, type ToneStyle } from './doc-diagram-palettes.ts'

// ---- CJK Typography Measurement, Safe Wrapping & XML Escaping -------------------------------------------

const CJK_NO_LINE_START = new Set([
  '。', '，', '、', '；', '：', '！', '？', '）', '》', '】', '」', '』', '”', '’',
  '.', ',', ';', ':', '!', '?', ')', ']', '}', '%',
])

export function isFullWidthCodePoint(cp: number): boolean {
  return (
    (cp >= 0x1100 && cp <= 0x115f) ||
    (cp >= 0x2e80 && cp <= 0x303e) ||
    (cp >= 0x3041 && cp <= 0x33ff) ||
    (cp >= 0x3400 && cp <= 0x4dbf) ||
    (cp >= 0x4e00 && cp <= 0xa4cf) ||
    (cp >= 0xac00 && cp <= 0xd7af) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe10 && cp <= 0xfe6f) ||
    (cp >= 0xff01 && cp <= 0xff60) ||
    (cp >= 0xffe0 && cp <= 0xffe6) ||
    (cp >= 0x1f300 && cp <= 0x1faff) ||
    (cp >= 0x20000 && cp <= 0x2fa1f)
  )
}

export function measureCharEm(ch: string): number {
  const cp = ch.codePointAt(0)
  if (cp === undefined) return 0
  if (isFullWidthCodePoint(cp)) return 1.04
  if (ch === ' ' || ch === '\t') return 0.32
  if ('WM@%&'.includes(ch)) return 0.78
  if (cp >= 0x41 && cp <= 0x5a) return 0.66
  if ("ilI1tfrj.,:;!|'`()[]{}".includes(ch)) return 0.36
  return 0.56
}

export function measureTextPx(text: string, fontSize: number, bold = false): number {
  let ems = 0
  for (const ch of text) {
    ems += measureCharEm(ch)
  }
  return ems * fontSize * (bold ? 1.06 : 1.0)
}

export interface WrappedTextResult {
  lines: string[]
  maxLineWidth: number
  truncated: boolean
}

function tokenizeForWrap(paragraph: string): string[] {
  const tokens: string[] = []
  let asciiBuf = ''
  const flushAscii = () => {
    if (asciiBuf) {
      tokens.push(asciiBuf)
      asciiBuf = ''
    }
  }
  for (const ch of paragraph) {
    const cp = ch.codePointAt(0) ?? 0
    if (isFullWidthCodePoint(cp)) {
      flushAscii()
      tokens.push(ch)
    } else if (ch === ' ' || ch === '\t') {
      flushAscii()
      tokens.push(' ')
    } else {
      asciiBuf += ch
    }
  }
  flushAscii()
  return tokens
}

export function wrapText(
  text: string,
  maxWidthPx: number,
  fontSize: number,
  bold = false,
  maxLines?: number,
): WrappedTextResult {
  const safeMax = Math.max(fontSize * 2.2, maxWidthPx)
  const paragraphs = text.replace(/\r\n/g, '\n').split('\n')
  const lines: string[] = []

  for (const rawPara of paragraphs) {
    const para = rawPara.trim()
    if (!para) {
      if (lines.length > 0) lines.push('')
      continue
    }
    const tokens = tokenizeForWrap(para)
    let current = ''

    const pushCurrent = () => {
      const cleaned = current.trimEnd()
      if (cleaned.length > 0) lines.push(cleaned)
      current = ''
    }

    for (const token of tokens) {
      if (token === ' ') {
        if (!current) continue
        if (measureTextPx(`${current} `, fontSize, bold) <= safeMax) {
          current += ' '
        } else {
          pushCurrent()
        }
        continue
      }

      const candidate = current + token
      if (measureTextPx(candidate, fontSize, bold) <= safeMax) {
        current = candidate
        continue
      }

      // Avoid stranding closing CJK/ASCII punctuation at line start if it fits with a slight tolerance
      if (
        current &&
        token.length === 1 &&
        CJK_NO_LINE_START.has(token) &&
        measureTextPx(candidate, fontSize, bold) <= safeMax + fontSize * 0.55
      ) {
        current = candidate
        continue
      }

      if (current) {
        pushCurrent()
      }

      if (measureTextPx(token, fontSize, bold) <= safeMax) {
        current = token
      } else {
        // Hard-break an oversized continuous ASCII token so it never overflows its box
        let slice = ''
        for (const ch of token) {
          if (slice && measureTextPx(slice + ch, fontSize, bold) > safeMax) {
            lines.push(slice)
            slice = ch
          } else {
            slice += ch
          }
        }
        current = slice
      }
    }

    if (current.trimEnd().length > 0) {
      lines.push(current.trimEnd())
    }
  }

  if (lines.length === 0) lines.push('')

  let truncated = false
  if (maxLines !== undefined && maxLines > 0 && lines.length > maxLines) {
    truncated = true
    const kept = lines.slice(0, maxLines)
    let last = kept[maxLines - 1]!.trimEnd()
    while (last.length > 1 && measureTextPx(`${last}…`, fontSize, bold) > safeMax) {
      last = Array.from(last).slice(0, -1).join('')
    }
    kept[maxLines - 1] = `${last}…`
    lines.length = 0
    lines.push(...kept)
  }

  let maxLineWidth = 0
  for (const line of lines) {
    const w = measureTextPx(line, fontSize, bold)
    if (w > maxLineWidth) maxLineWidth = w
  }
  return { lines, maxLineWidth, truncated }
}

/** Escape text for safe SVG XML content & attribute values (strips invalid XML 1.0 control chars). */
export function escapeXml(raw: string): string {
  // eslint-disable-next-line no-control-regex
  const cleaned = raw.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '')
  return cleaned
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;')
}

/** Sanitize arbitrary ID into a valid Mermaid node identifier. */
export function sanitizeMermaidId(raw: string, fallbackPrefix = 'n'): string {
  const cleaned = raw.replace(/[^A-Za-z0-9_]/g, '_')
  if (!cleaned) return fallbackPrefix
  return /^[A-Za-z_]/.test(cleaned) ? cleaned : `${fallbackPrefix}_${cleaned}`
}

/** Escape text for quoted Mermaid node/edge labels (avoids breaking quotes, newlines, or brackets). */
export function escapeMermaidLabel(raw: string): string {
  return raw
    .replace(/\r\n/g, '\n')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/\n/g, '<br/>')
    .trim()
}

// ---- Output & Manifest Contracts ------------------------------------------------------------------------

export interface DocDiagramRenderOutput {
  type: DiagramSpec['type']
  title: string
  palette: DiagramPaletteName
  svg: string
  mermaid: string
  width: number
  height: number
  nodeCount: number
  edgeCount: number
  warnings: string[]
  sha256: string
  specSha256: string
}

export interface DocDiagramResult {
  ok: true
  type: DiagramSpec['type']
  title: string
  palette: DiagramPaletteName
  width: number
  height: number
  nodeCount: number
  edgeCount: number
  warnings: string[]
  sha256: string
  specSha256: string
  outputPaths: {
    svg: string
    mermaid: string | null
    spec: string | null
  }
  bytes: {
    svg: number
    mermaid: number
  }
}
