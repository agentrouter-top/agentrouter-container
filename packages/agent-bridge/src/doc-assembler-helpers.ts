// Safe sandbox file loaders, BOM/frontmatter/nested-fence helpers, diagram embed resolution,
// and formatting utilities shared by `doc-assembler.ts`.
import { createHash, randomUUID } from 'node:crypto'
import { interpolateJsonDataTokens } from './doc-data-sources.ts'
import { lstat, mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import path from 'node:path'
import {
  DOC_PROJECT_FILENAME,
  DocProjectConfigSchema,
  VAULT_LINKS_FILENAME,
  VaultLinksFileSchema,
  type AudiencePersonaCard,
  type DocAssembleDiagramRecord,
  type DocAssembleManifest,
  type DocCitationStyle,
  type DocProjectConfig,
  type VaultLinkEntry,
  type VaultLinksFile,
} from './doc-engineering-types.ts'
import {
  DiagramSpecSchema,
  deriveDiagramOutputPaths,
  isRenderedSvgFresh,
  parseSvgHeaderMeta,
  runSandboxDocDiagram,
} from './doc-diagram.ts'
import {
  COMPLIANCE_MATRIX_TOKEN_RE,
  DATA_TABLE_TOKEN_RE,
  DATA_TOKEN_RE,
  renderMarkdownDataTable,
  type loadSandboxDataBindings,
} from './doc-data-sources.ts'
import {
  renderComplianceMatrixMarkdown,
  type loadRequirementsLedger,
} from './facts-ledger/requirements.ts'
import { assertPathSafelyInsideRoot, isPathSafelyInsideRoot } from './path-safety.ts'

export function assertCleanRelativePath(raw: string): string {
  const trimmed = raw.trim()
  if (!trimmed || trimmed.includes('\0') || /^[a-zA-Z]:/.test(trimmed) || path.isAbsolute(trimmed)) {
    throw new Error(`Path must be relative inside project sandbox: ${JSON.stringify(raw)}`)
  }
  const segments = trimmed.split(/[\\/]+/).filter(Boolean)
  if (segments.length === 0 || segments.some((s) => s === '..')) {
    throw new Error(`Path traversal is not allowed: ${JSON.stringify(raw)}`)
  }
  return trimmed.replace(/\\/g, '/')
}

export async function resolveSafeSandboxFile(
  sandboxDir: string,
  relPath: string,
): Promise<{ cleanRel: string; absPath: string }> {
  const root = path.resolve(sandboxDir)
  const cleanRel = assertCleanRelativePath(relPath)
  const absPath = path.resolve(root, cleanRel)
  await assertPathSafelyInsideRoot(root, absPath)
  return { cleanRel, absPath }
}

async function readSafeJsonFile<T>(
  sandboxDir: string,
  relPath: string,
): Promise<{ path: string; data: T } | null> {
  const root = path.resolve(sandboxDir)
  const { cleanRel, absPath } = await resolveSafeSandboxFile(root, relPath)
  let st
  try {
    st = await lstat(absPath)
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return null
    throw err
  }
  if (st.isSymbolicLink() || !(await isPathSafelyInsideRoot(root, absPath))) {
    throw new Error(`Refusing unsafe symlink or escaped file: ${cleanRel}`)
  }
  const raw = (await readFile(absPath, 'utf8')).replace(/^\uFEFF/, '')
  return { path: cleanRel, data: JSON.parse(raw) as T }
}

export async function loadVaultLinks(
  sandboxDir: string,
  vaultLinksPath?: string,
): Promise<{ path: string; config: VaultLinksFile; byId: Map<string, VaultLinkEntry> } | null> {
  const target = vaultLinksPath ?? VAULT_LINKS_FILENAME
  const loaded = await readSafeJsonFile<unknown>(sandboxDir, target)
  if (!loaded) {
    if (vaultLinksPath) throw new Error(`Vault links manifest not found: ${target}`)
    return null
  }
  const parsed = VaultLinksFileSchema.parse(loaded.data)
  const byId = new Map<string, VaultLinkEntry>(parsed.links.map((link) => [link.id, link]))
  return { path: loaded.path, config: parsed, byId }
}

export async function loadDocProjectConfig(
  sandboxDir: string,
  projectConfigPath?: string,
): Promise<{ path: string; config: DocProjectConfig } | null> {
  const target = projectConfigPath ?? DOC_PROJECT_FILENAME
  const loaded = await readSafeJsonFile<unknown>(sandboxDir, target)
  if (!loaded) {
    if (projectConfigPath) throw new Error(`Document project config not found: ${target}`)
    return null
  }
  return { path: loaded.path, config: DocProjectConfigSchema.parse(loaded.data) }
}

export function stripYamlFrontmatter(content: string): string {
  const norm = content.replace(/^\uFEFF/, '').replace(/\r\n?/g, '\n')
  const open = /^---[ \t]*\n/.exec(norm)
  if (!open) return norm
  const rest = norm.slice(open[0].length)
  const close = /(?:^|\n)---[ \t]*(?:\n|$)/.exec(rest)
  if (!close) return norm
  return rest.slice(close.index + close[0].length).replace(/^\n+/, '')
}

export interface MarkdownFenceState {
  inFence: boolean
  char: '`' | '~' | ''
  len: number
}

/**
 * CommonMark §4.5 compliant fence state tracker supporting nested 4+-backtick and tilde fences.
 * Returns `true` when the current line belongs to a fenced code block (opening, body, or closing line).
 */
export function stepMarkdownFenceState(line: string, state: MarkdownFenceState): boolean {
  const trimmed = line.trimStart()
  const leadingSpaces = line.length - trimmed.length
  if (leadingSpaces > 3) return state.inFence

  if (!state.inFence) {
    const mOpen = /^(`{3,}|~{3,})(.*)$/.exec(trimmed)
    if (!mOpen) return false
    const marker = mOpen[1]!
    const ch = marker[0] as '`' | '~'
    const info = mOpen[2] ?? ''
    if (ch === '`' && info.includes('`')) return false
    state.inFence = true
    state.char = ch
    state.len = marker.length
    return true
  }

  const closeRe = state.char === '`' ? /^(`{3,})\s*$/ : /^(~{3,})\s*$/
  const mClose = closeRe.exec(trimmed)
  if (mClose && mClose[1]!.length >= state.len) {
    state.inFence = false
    state.char = ''
    state.len = 0
    return true
  }
  return true
}

export function flattenFactObject(
  input: unknown,
  prefix: string,
  out: Map<string, string>,
  depth = 0,
): void {
  if (depth > 6 || input === null || input === undefined) return
  if (typeof input === 'string' || typeof input === 'number' || typeof input === 'boolean') {
    if (prefix) out.set(prefix, String(input))
    return
  }
  if (typeof input === 'object' && !Array.isArray(input)) {
    for (const [k, v] of Object.entries(input as Record<string, unknown>)) {
      if (k === '__proto__' || k === 'constructor' || k === 'prototype') continue
      const nextKey = prefix ? `${prefix}.${k}` : k
      flattenFactObject(v, nextKey, out, depth + 1)
    }
  }
}

export async function loadFactsFromFile(
  sandboxDir: string,
  relPath: string,
  target: Map<string, string>,
): Promise<void> {
  const root = path.resolve(sandboxDir)
  const { cleanRel, absPath } = await resolveSafeSandboxFile(root, relPath)
  const st = await lstat(absPath)
  if (st.isSymbolicLink() || !(await isPathSafelyInsideRoot(root, absPath))) {
    throw new Error(`Refusing unsafe facts file: ${cleanRel}`)
  }
  const raw = (await readFile(absPath, 'utf8')).replace(/^\uFEFF/, '')
  const trimmed = raw.trim()
  if (!trimmed) return
  if (cleanRel.toLowerCase().endsWith('.json') || trimmed.startsWith('{')) {
    const parsed = JSON.parse(trimmed) as unknown
    flattenFactObject(parsed, '', target)
    return
  }
  for (const rawLine of trimmed.replace(/\r\n?/g, '\n').split('\n')) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#')) continue
    const idx = line.indexOf(':')
    if (idx <= 0) continue
    const key = line.slice(0, idx).trim()
    const val = line.slice(idx + 1).trim().replace(/^["']|["']$/g, '')
    if (key && val) target.set(key, val)
  }
}

export function sha256Hex(content: string | Buffer): string {
  return createHash('sha256').update(content).digest('hex')
}

export async function writeAtomicUtf8(absPath: string, content: string): Promise<void> {
  await mkdir(path.dirname(absPath), { recursive: true })
  const tmpPath = `${absPath}.tmp.${process.pid}.${Date.now()}.${randomUUID().slice(0, 6)}`
  await writeFile(tmpPath, content, 'utf8')
  await rename(tmpPath, absPath)
}

export function formatVaultCitation(
  link: VaultLinkEntry,
  anchor: string | undefined,
  style: DocCitationStyle,
): string {
  if (style === 'preserve') return anchor ? `ref://vault/${link.id}#${anchor}` : `ref://vault/${link.id}`
  if (style === 'footnote') return `[^vault-${link.id}]`
  const ver = link.version ? ` (${link.version})` : ''
  const sec = anchor ? ` §${anchor}` : ''
  return `[参考: ${link.title}${ver}${sec}]`
}

/**
 * Normalizes diagram titles for Markdown image alt text without breaking `![alt](url)` parsers:
 * converts ASCII square brackets `[...]` to fullwidth `［...］` instead of `\[...\]`.
 */
export function escapeMarkdownAlt(text: string): string {
  return text.replace(/[\r\n]+/g, ' ').replace(/\[/g, '［').replace(/\]/g, '］').trim()
}

export function computeRelativePosixLink(fromFileRel: string, targetFileRel: string): string {
  const fromDir = path.posix.dirname(fromFileRel.replace(/\\/g, '/'))
  const rel = path.posix.relative(fromDir === '.' ? '' : fromDir, targetFileRel.replace(/\\/g, '/'))
  return rel || path.posix.basename(targetFileRel)
}

export async function resolveOrRenderDiagramEmbed(opts: {
  sandboxRoot: string
  specRelPath: string
  citedInFile: string
  resolvedOutputRel: string
  diagramCache: Map<string, DocAssembleDiagramRecord>
  facts?: ReadonlyMap<string, string>
  dataScalars?: ReadonlyMap<string, string>
}): Promise<{ markdown: string; record: DocAssembleDiagramRecord }> {
  const { cleanRel: specRel, absPath: specAbs } = await resolveSafeSandboxFile(opts.sandboxRoot, opts.specRelPath)
  const existing = opts.diagramCache.get(specRel)
  if (existing) {
    if (!existing.citedIn.includes(opts.citedInFile)) existing.citedIn.push(opts.citedInFile)
    const relLink = computeRelativePosixLink(opts.resolvedOutputRel, existing.svgPath)
    return { markdown: `![${escapeMarkdownAlt(existing.title)}](${relLink})`, record: existing }
  }
  let st
  try {
    st = await lstat(specAbs)
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') throw new Error(`Diagram spec not found: ${specRel}`)
    throw err
  }
  if (st.isSymbolicLink() || !(await isPathSafelyInsideRoot(opts.sandboxRoot, specAbs))) {
    throw new Error(`Refusing unsafe symlink diagram spec: ${specRel}`)
  }

  const rawBuf = await readFile(specAbs)
  const rawJson = JSON.parse(rawBuf.toString('utf8').replace(/^\uFEFF/, '')) as unknown
  const interpolated =
    opts.facts || opts.dataScalars
      ? interpolateJsonDataTokens(rawJson, opts.facts ?? new Map(), opts.dataScalars ?? new Map())
      : { value: rawJson, changed: false }
  const specSha256 = interpolated.changed
    ? sha256Hex(JSON.stringify(interpolated.value))
    : sha256Hex(rawBuf)
  const parsedSpec = DiagramSpecSchema.parse(interpolated.value)
  const derived = deriveDiagramOutputPaths({ specPath: specRel, title: parsedSpec.title, writeMermaid: true })
  const { cleanRel: svgRel, absPath: svgAbs } = await resolveSafeSandboxFile(opts.sandboxRoot, derived.svgPath)
  const mermaidResolved = derived.mermaidPath
    ? await resolveSafeSandboxFile(opts.sandboxRoot, derived.mermaidPath)
    : null

  let record: DocAssembleDiagramRecord | null = null
  try {
    const svgSt = await lstat(svgAbs)
    if (!svgSt.isSymbolicLink() && (await isPathSafelyInsideRoot(opts.sandboxRoot, svgAbs))) {
      const existingSvg = await readFile(svgAbs, 'utf8')
      const mermaidExists = mermaidResolved
        ? await lstat(mermaidResolved.absPath)
            .then((ms) => !ms.isSymbolicLink())
            .catch(() => false)
        : true
      const expectedSha = interpolated.changed ? sha256Hex(JSON.stringify(parsedSpec)) : specSha256
      if (mermaidExists && (isRenderedSvgFresh(existingSvg, specSha256) || isRenderedSvgFresh(existingSvg, expectedSha))) {
        const meta = parseSvgHeaderMeta(existingSvg)
        if (meta) {
          record = {
            specPath: specRel,
            svgPath: svgRel,
            mermaidPath: mermaidResolved?.cleanRel ?? null,
            type: parsedSpec.type,
            title: parsedSpec.title,
            specSha256,
            svgSha256: sha256Hex(existingSvg),
            width: meta.width,
            height: meta.height,
            rendered: false,
            cacheHit: true,
            citedIn: [opts.citedInFile],
          }
        }
      }
    }
  } catch {
    // Missing or unreadable SVG -> deterministic re-render below
  }

  if (!record) {
    const rendered = await runSandboxDocDiagram({
      sandboxDir: opts.sandboxRoot,
      ...(interpolated.changed ? { spec: interpolated.value } : { specPath: specRel }),
      outputSvgPath: svgRel,
      outputMermaidPath: mermaidResolved?.cleanRel,
      writeMermaid: true,
    })
    record = {
      specPath: specRel,
      svgPath: rendered.outputPaths.svg,
      mermaidPath: rendered.outputPaths.mermaid,
      type: rendered.type,
      title: rendered.title,
      specSha256: rendered.specSha256,
      svgSha256: rendered.sha256,
      width: rendered.width,
      height: rendered.height,
      rendered: true,
      cacheHit: false,
      citedIn: [opts.citedInFile],
    }
  }

  opts.diagramCache.set(specRel, record)
  const relLink = computeRelativePosixLink(opts.resolvedOutputRel, record.svgPath)
  return { markdown: `![${escapeMarkdownAlt(record.title)}](${relLink})`, record }
}

export function summarizePersona(
  p: AudiencePersonaCard,
): NonNullable<DocAssembleManifest['audiencePersona']> {
  return {
    ...(p.name ? { name: p.name } : {}),
    targetAudience: p.targetAudience,
    evaluators: p.evaluators,
    redLinesCount: p.redLines.length,
  }
}

export function expandAssemblerDataLine(opts: {
  line: string
  file: string
  lineNo: number
  facts: ReadonlyMap<string, string>
  dataBindings: Awaited<ReturnType<typeof loadSandboxDataBindings>>
  loadedReqs: Awaited<ReturnType<typeof loadRequirementsLedger>> | null
  unresolvedDataRefs: Array<{ token: string; file: string; line: number }>
  onComplianceMatrixEmbedded: () => void
}): string {
  let out = opts.line.replace(new RegExp(DATA_TOKEN_RE.source, DATA_TOKEN_RE.flags), (full, key: string) => {
    if (opts.dataBindings.scalars.has(key)) return opts.dataBindings.scalars.get(key)!
    if (opts.facts.has(key)) return opts.facts.get(key)!
    opts.unresolvedDataRefs.push({ token: full, file: opts.file, line: opts.lineNo })
    return full
  })
  out = out.replace(
    new RegExp(DATA_TABLE_TOKEN_RE.source, DATA_TABLE_TOKEN_RE.flags),
    (full, name: string, colsRaw?: string) => {
      const tbl = opts.dataBindings.tables.get(name)
      if (!tbl) {
        opts.unresolvedDataRefs.push({ token: full, file: opts.file, line: opts.lineNo })
        return full
      }
      const cols = colsRaw ? colsRaw.split(',').map((c) => c.trim()).filter(Boolean) : undefined
      return renderMarkdownDataTable(tbl, cols)
    },
  )
  return out.replace(
    new RegExp(COMPLIANCE_MATRIX_TOKEN_RE.source, COMPLIANCE_MATRIX_TOKEN_RE.flags),
    (full, argRaw?: string) => {
      if (!opts.loadedReqs?.exists) {
        opts.unresolvedDataRefs.push({ token: full, file: opts.file, line: opts.lineNo })
        return full
      }
      const arg = (argRaw ?? '').trim()
      opts.onComplianceMatrixEmbedded()
      return renderComplianceMatrixMarkdown(opts.loadedReqs.ledger.requirements, {
        mandatoryOnly: arg === 'mandatory',
        category: arg.startsWith('category=') ? arg.slice('category='.length).trim() : undefined,
      }).trimEnd()
    },
  )
}
