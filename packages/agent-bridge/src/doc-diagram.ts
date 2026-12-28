// Platform Native Document Visual Distillation & Auto-Diagramming Engine (`doc_diagram`).
// Deterministic 0-external-dependency SVG + Mermaid generator supporting 4 high-frequency
// Chinese business/proposal diagram types (`flowchart`, `gantt`, `matrix`, `org_roadmap`)
// with CJK typography safety, color-blind-safe executive palettes, and sandbox-safe atomic I/O.
import { createHash, randomUUID } from 'node:crypto'
import { lstat, mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { renderFlowchartDiagram } from './doc-diagram-flowchart.ts'
import { renderGanttDiagram } from './doc-diagram-gantt.ts'
import { renderMatrixDiagram } from './doc-diagram-matrix.ts'
import { renderOrgRoadmapDiagram } from './doc-diagram-org-roadmap.ts'
import {
  DIAGRAM_ENGINE_VERSION,
  DIAGRAM_PALETTES,
  DiagramPaletteNameSchema,
  DiagramSpecSchema,
  type DiagramPaletteName,
  type DiagramSpec,
  type DiagramSpecInput,
  type DocDiagramRenderOutput,
  type DocDiagramResult,
} from './doc-diagram-types.ts'
import { assertPathSafelyInsideRoot, isPathSafelyInsideRoot } from './path-safety.ts'

export * from './doc-diagram-types.ts'

function sha256Hex(content: string | Buffer): string {
  return createHash('sha256').update(content).digest('hex')
}

function assertCleanRelativePath(raw: string): string {
  const trimmed = raw.trim()
  if (!trimmed || trimmed.includes('\0') || /^[a-zA-Z]:/.test(trimmed) || path.isAbsolute(trimmed)) {
    throw new Error(`Diagram path must be relative inside project sandbox: ${JSON.stringify(raw)}`)
  }
  const segments = trimmed.split(/[\\/]+/).filter(Boolean)
  if (segments.length === 0 || segments.some((s) => s === '..')) {
    throw new Error(`Diagram path traversal is not allowed: ${JSON.stringify(raw)}`)
  }
  return trimmed.replace(/\\/g, '/')
}

async function resolveSafeDiagramFile(sandboxDir: string, relPath: string): Promise<{
  cleanRel: string
  absPath: string
}> {
  const root = path.resolve(sandboxDir)
  const cleanRel = assertCleanRelativePath(relPath)
  const absPath = path.resolve(root, cleanRel)
  await assertPathSafelyInsideRoot(root, absPath)
  return { cleanRel, absPath }
}

async function writeAtomicUtf8(absPath: string, content: string): Promise<void> {
  await mkdir(path.dirname(absPath), { recursive: true })
  const tmpPath = `${absPath}.tmp.${process.pid}.${Date.now()}.${randomUUID().slice(0, 6)}`
  await writeFile(tmpPath, content, 'utf8')
  await rename(tmpPath, absPath)
}

function slugifyTitle(title: string): string {
  const ascii = title
    .toLowerCase()
    .replace(/[^a-z0-9\u4e00-\u9fff]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48)
  return ascii || 'diagram'
}

/** Derive default `.svg` and `.mmd` sibling paths from a `.diagram.json` spec path (or title slug). */
export function deriveDiagramOutputPaths(opts: {
  specPath?: string
  title: string
  outputSvgPath?: string
  outputMermaidPath?: string
  writeMermaid?: boolean
}): { svgPath: string; mermaidPath: string | null } {
  let svgPath: string
  if (opts.outputSvgPath) {
    svgPath = assertCleanRelativePath(opts.outputSvgPath)
  } else if (opts.specPath) {
    const cleanSpec = assertCleanRelativePath(opts.specPath)
    if (cleanSpec.toLowerCase().endsWith('.diagram.json')) {
      svgPath = `${cleanSpec.slice(0, -'.diagram.json'.length)}.svg`
    } else if (cleanSpec.toLowerCase().endsWith('.json')) {
      svgPath = `${cleanSpec.slice(0, -'.json'.length)}.svg`
    } else {
      svgPath = `${cleanSpec}.svg`
    }
  } else {
    svgPath = `diagrams/${slugifyTitle(opts.title)}.svg`
  }

  let mermaidPath: string | null = null
  if (opts.writeMermaid !== false) {
    if (opts.outputMermaidPath) {
      mermaidPath = assertCleanRelativePath(opts.outputMermaidPath)
    } else if (svgPath.toLowerCase().endsWith('.svg')) {
      mermaidPath = `${svgPath.slice(0, -4)}.mmd`
    } else {
      mermaidPath = `${svgPath}.mmd`
    }
  }
  return { svgPath, mermaidPath }
}

/** Check whether an existing SVG file already matches the given `specSha256` & current engine version. */
export function isRenderedSvgFresh(svgContent: string, specSha256: string): boolean {
  const marker = `<!-- agentrouter-doc-diagram specSha256="${specSha256}" engine="${DIAGRAM_ENGINE_VERSION}" -->`
  return svgContent.includes(marker)
}

/** Parse embedded SVG dimensions & title from a previously rendered diagram SVG (cache-hit fast path). */
export function parseSvgHeaderMeta(svgContent: string): { width: number; height: number } | null {
  const m = svgContent.match(/<svg[^>]*\bwidth="(\d+)"[^>]*\bheight="(\d+)"/)
  if (!m) return null
  return { width: Number(m[1]), height: Number(m[2]) }
}

/**
 * Pure deterministic renderer: validates `DiagramSpec`, computes canonical `specSha256`,
 * and produces standalone `.svg` + companion `.mmd` Mermaid source in memory.
 */
export function renderDiagramSpec(
  rawSpec: DiagramSpecInput | unknown,
  options?: { paletteOverride?: DiagramPaletteName; specSha256Override?: string },
): DocDiagramRenderOutput {
  const parsed: DiagramSpec = DiagramSpecSchema.parse(rawSpec)
  const effectivePaletteName = options?.paletteOverride
    ? DiagramPaletteNameSchema.parse(options.paletteOverride)
    : parsed.palette
  const effectiveSpec: DiagramSpec =
    effectivePaletteName === parsed.palette ? parsed : { ...parsed, palette: effectivePaletteName }
  const palette = DIAGRAM_PALETTES[effectivePaletteName]
  const specSha256 = options?.specSha256Override ?? sha256Hex(JSON.stringify(effectiveSpec))

  let rendered
  switch (effectiveSpec.type) {
    case 'flowchart':
      rendered = renderFlowchartDiagram(effectiveSpec, palette, specSha256)
      break
    case 'gantt':
      rendered = renderGanttDiagram(effectiveSpec, palette, specSha256)
      break
    case 'matrix':
      rendered = renderMatrixDiagram(effectiveSpec, palette, specSha256)
      break
    case 'org_roadmap':
      rendered = renderOrgRoadmapDiagram(effectiveSpec, palette, specSha256)
      break
  }

  return {
    type: effectiveSpec.type,
    title: effectiveSpec.title,
    palette: effectivePaletteName,
    svg: rendered.svg,
    mermaid: rendered.mermaid,
    width: rendered.width,
    height: rendered.height,
    nodeCount: rendered.nodeCount,
    edgeCount: rendered.edgeCount,
    warnings: rendered.warnings,
    sha256: sha256Hex(rendered.svg),
    specSha256,
  }
}

export interface RunSandboxDocDiagramOptions {
  sandboxDir: string
  specPath?: string
  spec?: DiagramSpecInput | unknown
  outputSvgPath?: string
  outputMermaidPath?: string
  writeMermaid?: boolean
  writeSpecPath?: string
  palette?: DiagramPaletteName
}

export async function runSandboxDocDiagram(
  options: RunSandboxDocDiagramOptions,
): Promise<DocDiagramResult> {
  const sandboxRoot = path.resolve(options.sandboxDir)
  let rawSpec: unknown
  let loadedSpecRel: string | null = null
  let rawSpecSha256: string | undefined

  if (options.specPath) {
    const { cleanRel, absPath } = await resolveSafeDiagramFile(sandboxRoot, options.specPath)
    let st
    try {
      st = await lstat(absPath)
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
        throw new Error(`Diagram spec file not found: ${cleanRel}`)
      }
      throw err
    }
    if (st.isSymbolicLink() || !(await isPathSafelyInsideRoot(sandboxRoot, absPath))) {
      throw new Error(`Refusing unsafe symlink diagram spec: ${cleanRel}`)
    }
    const rawBuf = await readFile(absPath)
    rawSpecSha256 = sha256Hex(rawBuf)
    try {
      rawSpec = JSON.parse(rawBuf.toString('utf8')) as unknown
    } catch (err) {
      throw new Error(
        `Invalid JSON in diagram spec '${cleanRel}': ${err instanceof Error ? err.message : String(err)}`,
      )
    }
    loadedSpecRel = cleanRel
  } else if (options.spec !== undefined) {
    rawSpec = options.spec
  } else {
    throw new Error('Either specPath or inline spec must be provided to runSandboxDocDiagram')
  }

  // If palette override is supplied with a file spec, mix it into cache hash so palette changes invalidate SVG cache
  const effectiveSpecSha =
    rawSpecSha256 && options.palette
      ? sha256Hex(`${rawSpecSha256}:${options.palette}`)
      : rawSpecSha256

  const rendered = renderDiagramSpec(rawSpec, {
    paletteOverride: options.palette,
    specSha256Override: effectiveSpecSha,
  })

  let writtenSpecRel: string | null = loadedSpecRel
  if (options.writeSpecPath) {
    const { cleanRel, absPath } = await resolveSafeDiagramFile(sandboxRoot, options.writeSpecPath)
    const canonicalSpec = DiagramSpecSchema.parse(rawSpec)
    const specJson = `${JSON.stringify(
      options.palette ? { ...canonicalSpec, palette: options.palette } : canonicalSpec,
      null,
      2,
    )}\n`
    await writeAtomicUtf8(absPath, specJson)
    writtenSpecRel = cleanRel
  }

  const derived = deriveDiagramOutputPaths({
    specPath: writtenSpecRel ?? undefined,
    title: rendered.title,
    outputSvgPath: options.outputSvgPath,
    outputMermaidPath: options.outputMermaidPath,
    writeMermaid: options.writeMermaid,
  })

  const { cleanRel: svgRel, absPath: svgAbs } = await resolveSafeDiagramFile(
    sandboxRoot,
    derived.svgPath,
  )
  await writeAtomicUtf8(svgAbs, rendered.svg)
  const svgBytes = Buffer.byteLength(rendered.svg, 'utf8')

  let mermaidRel: string | null = null
  let mermaidBytes = 0
  if (derived.mermaidPath) {
    const resolvedMmd = await resolveSafeDiagramFile(sandboxRoot, derived.mermaidPath)
    await writeAtomicUtf8(resolvedMmd.absPath, rendered.mermaid)
    mermaidRel = resolvedMmd.cleanRel
    mermaidBytes = Buffer.byteLength(rendered.mermaid, 'utf8')
  }

  return {
    ok: true,
    type: rendered.type,
    title: rendered.title,
    palette: rendered.palette,
    width: rendered.width,
    height: rendered.height,
    nodeCount: rendered.nodeCount,
    edgeCount: rendered.edgeCount,
    warnings: rendered.warnings,
    sha256: rendered.sha256,
    specSha256: rendered.specSha256,
    outputPaths: {
      svg: svgRel,
      mermaid: mermaidRel,
      spec: writtenSpecRel,
    },
    bytes: {
      svg: svgBytes,
      mermaid: mermaidBytes,
    },
  }
}
