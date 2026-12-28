// Layer 1 + Layer 2 + Layer 3 Platform Native Modular Document Assembler (`doc_assemble`).
// Deterministic 0-token TypeScript build primitive replacing throwaway per-project merge scripts:
//   - Reads optional flexible `doc-project.json` (no rigid folder schema) OR explicit `sources[]`
//   - Loads Personal Vault read-only links (`vault-links.json`) and resolves `ref://vault/<id>[#anchor]`
//   - Interpolates shared `{{fact.<key>}}` tokens outside fenced code blocks
//   - Emits assembled Markdown + deterministic Build Manifest with per-source SHA-256 lineage & line map
import { createHash, randomUUID } from 'node:crypto'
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
  type DocAssembleResult,
  type DocAssembleSourceLineage,
  type DocAssembleVaultRefRecord,
  type DocCitationStyle,
  type DocProjectConfig,
  type DocSourceEntry,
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
import { assertPathSafelyInsideRoot, isPathSafelyInsideRoot } from './path-safety.ts'

const FENCE_RE = /^\s*(```|~~~)/
const FACT_TOKEN_RE = /\{\{\s*fact\.([\u4e00-\u9fffA-Za-z0-9_.-]+)\s*\}\}/g
export const DIAGRAM_EMBED_TOKEN_RE = /\{\{\s*diagram\s*:\s*([^}\s][^}]*?)\s*\}\}/g
export const VAULT_REF_URI_RE = /ref:\/\/vault\/([A-Za-z0-9._-]+)(?:#([A-Za-z0-9._\-\u4e00-\u9fff/]+))?/g

function assertCleanRelativePath(raw: string): string {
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

export async function resolveSafeSandboxFile(sandboxDir: string, relPath: string): Promise<{
  cleanRel: string
  absPath: string
}> {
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
  const raw = await readFile(absPath, 'utf8')
  return { path: cleanRel, data: JSON.parse(raw) as T }
}

export async function loadVaultLinks(
  sandboxDir: string,
  vaultLinksPath?: string,
): Promise<{ path: string; config: VaultLinksFile; byId: Map<string, VaultLinkEntry> } | null> {
  const target = vaultLinksPath ?? VAULT_LINKS_FILENAME
  const loaded = await readSafeJsonFile<unknown>(sandboxDir, target)
  if (!loaded) {
    if (vaultLinksPath) {
      throw new Error(`Vault links manifest not found: ${target}`)
    }
    return null
  }
  const parsed = VaultLinksFileSchema.parse(loaded.data)
  const byId = new Map<string, VaultLinkEntry>()
  for (const link of parsed.links) {
    byId.set(link.id, link)
  }
  return { path: loaded.path, config: parsed, byId }
}

export async function loadDocProjectConfig(
  sandboxDir: string,
  projectConfigPath?: string,
): Promise<{ path: string; config: DocProjectConfig } | null> {
  const target = projectConfigPath ?? DOC_PROJECT_FILENAME
  const loaded = await readSafeJsonFile<unknown>(sandboxDir, target)
  if (!loaded) {
    if (projectConfigPath) {
      throw new Error(`Document project config not found: ${target}`)
    }
    return null
  }
  return { path: loaded.path, config: DocProjectConfigSchema.parse(loaded.data) }
}

function stripYamlFrontmatter(content: string): string {
  const norm = content.replace(/\r\n/g, '\n')
  if (!norm.startsWith('---\n')) return norm
  const endIdx = norm.indexOf('\n---\n', 4)
  if (endIdx === -1) return norm
  return norm.slice(endIdx + 5).replace(/^\n+/, '')
}

function flattenFactObject(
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
  const raw = await readFile(absPath, 'utf8')
  const trimmed = raw.trim()
  if (!trimmed) return
  if (cleanRel.toLowerCase().endsWith('.json') || trimmed.startsWith('{')) {
    const parsed = JSON.parse(trimmed) as unknown
    flattenFactObject(parsed, '', target)
    return
  }
  // Lightweight flat key: value parser for YAML/text fact cards
  for (const rawLine of trimmed.replace(/\r\n/g, '\n').split('\n')) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#')) continue
    const idx = line.indexOf(':')
    if (idx <= 0) continue
    const key = line.slice(0, idx).trim()
    const val = line
      .slice(idx + 1)
      .trim()
      .replace(/^["']|["']$/g, '')
    if (key && val) target.set(key, val)
  }
}

function sha256Hex(content: string | Buffer): string {
  return createHash('sha256').update(content).digest('hex')
}

async function writeAtomicUtf8(absPath: string, content: string): Promise<void> {
  await mkdir(path.dirname(absPath), { recursive: true })
  const tmpPath = `${absPath}.tmp.${process.pid}.${Date.now()}.${randomUUID().slice(0, 6)}`
  await writeFile(tmpPath, content, 'utf8')
  await rename(tmpPath, absPath)
}

function formatVaultCitation(link: VaultLinkEntry, anchor: string | undefined, style: DocCitationStyle): string {
  if (style === 'preserve') {
    return anchor ? `ref://vault/${link.id}#${anchor}` : `ref://vault/${link.id}`
  }
  if (style === 'footnote') {
    return `[^vault-${link.id}]`
  }
  const ver = link.version ? ` (${link.version})` : ''
  const sec = anchor ? ` §${anchor}` : ''
  return `[参考: ${link.title}${ver}${sec}]`
}

export interface DocAssembleOptions {
  sandboxDir: string
  projectConfigPath?: string
  vaultLinksPath?: string
  sources?: Array<{
    id?: string
    title?: string
    path: string
    kind?: DocSourceEntry['kind']
    headingLevel?: number
    owns?: string[]
    refsOnly?: string[]
    optional?: boolean
  }>
  title?: string
  outputPath?: string
  manifestPath?: string
  writeManifest?: boolean
  citationStyle?: DocCitationStyle
  extraFacts?: Record<string, string | number | boolean>
  includeFrontHeader?: boolean
  failOnMissingVaultRef?: boolean
  failOnDraftVaultRef?: boolean
  failOnUnresolvedFact?: boolean
  failOnMissingDiagram?: boolean
}

function escapeMarkdownAlt(text: string): string {
  return text.replace(/[\r\n]+/g, ' ').replace(/([[\]])/g, '\\$1').trim()
}

function computeRelativePosixLink(fromFileRel: string, targetFileRel: string): string {
  const fromDir = path.posix.dirname(fromFileRel.replace(/\\/g, '/'))
  const rel = path.posix.relative(fromDir === '.' ? '' : fromDir, targetFileRel.replace(/\\/g, '/'))
  return rel || path.posix.basename(targetFileRel)
}

async function resolveOrRenderDiagramEmbed(opts: {
  sandboxRoot: string
  specRelPath: string
  citedInFile: string
  resolvedOutputRel: string
  diagramCache: Map<string, DocAssembleDiagramRecord>
}): Promise<{ markdown: string; record: DocAssembleDiagramRecord }> {
  const { cleanRel: specRel, absPath: specAbs } = await resolveSafeSandboxFile(
    opts.sandboxRoot,
    opts.specRelPath,
  )
  const existing = opts.diagramCache.get(specRel)
  if (existing) {
    if (!existing.citedIn.includes(opts.citedInFile)) {
      existing.citedIn.push(opts.citedInFile)
    }
    const relLink = computeRelativePosixLink(opts.resolvedOutputRel, existing.svgPath)
    return {
      markdown: `![${escapeMarkdownAlt(existing.title)}](${relLink})`,
      record: existing,
    }
  }

  let st
  try {
    st = await lstat(specAbs)
  } catch (err) {
    if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
      throw new Error(`Diagram spec not found: ${specRel}`)
    }
    throw err
  }
  if (st.isSymbolicLink() || !(await isPathSafelyInsideRoot(opts.sandboxRoot, specAbs))) {
    throw new Error(`Refusing unsafe symlink diagram spec: ${specRel}`)
  }

  const rawBuf = await readFile(specAbs)
  const specSha256 = sha256Hex(rawBuf)
  const parsedSpec = DiagramSpecSchema.parse(JSON.parse(rawBuf.toString('utf8')) as unknown)
  const derived = deriveDiagramOutputPaths({
    specPath: specRel,
    title: parsedSpec.title,
    writeMermaid: true,
  })
  const { cleanRel: svgRel, absPath: svgAbs } = await resolveSafeSandboxFile(
    opts.sandboxRoot,
    derived.svgPath,
  )
  const mermaidResolved = derived.mermaidPath
    ? await resolveSafeSandboxFile(opts.sandboxRoot, derived.mermaidPath)
    : null

  // Check staleness: reuse existing SVG + companion .mmd when embedded specSha256 matches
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
      if (mermaidExists && isRenderedSvgFresh(existingSvg, specSha256)) {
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
    // Missing or unreadable SVG -> fall through to deterministic re-render
  }

  if (!record) {
    const rendered = await runSandboxDocDiagram({
      sandboxDir: opts.sandboxRoot,
      specPath: specRel,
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
  return {
    markdown: `![${escapeMarkdownAlt(record.title)}](${relLink})`,
    record,
  }
}

export async function runSandboxDocAssemble(options: DocAssembleOptions): Promise<DocAssembleResult> {
  const sandboxRoot = path.resolve(options.sandboxDir)
  const loadedProject = await loadDocProjectConfig(sandboxRoot, options.projectConfigPath)
  const projectConfig = loadedProject?.config ?? null

  const effectiveSources: DocSourceEntry[] = (
    options.sources && options.sources.length > 0
      ? options.sources.map((s) => ({
          id: s.id,
          title: s.title,
          path: s.path,
          kind: s.kind ?? 'chapter',
          headingLevel: s.headingLevel,
          owns: s.owns,
          refsOnly: s.refsOnly,
          optional: Boolean(s.optional),
        }))
      : projectConfig?.sources ?? []
  )

  if (effectiveSources.length === 0) {
    throw new Error(
      `No sources specified and ${options.projectConfigPath ?? DOC_PROJECT_FILENAME} was not found in sandbox`,
    )
  }

  const resolvedOutputRel = assertCleanRelativePath(
    options.outputPath ?? projectConfig?.outputPath ?? 'deliverables/assembled.md',
  )
  const { absPath: absOutputPath } = await resolveSafeSandboxFile(sandboxRoot, resolvedOutputRel)

  const vaultLinksTarget = options.vaultLinksPath ?? projectConfig?.vaultLinksPath
  const loadedVault = await loadVaultLinks(sandboxRoot, vaultLinksTarget)
  const vaultById = loadedVault?.byId ?? new Map<string, VaultLinkEntry>()

  const facts = new Map<string, string>()
  if (projectConfig) {
    flattenFactObject(projectConfig.facts, '', facts)
    for (const fPath of projectConfig.factsFiles) {
      await loadFactsFromFile(sandboxRoot, fPath, facts)
    }
  }
  if (options.extraFacts) {
    flattenFactObject(options.extraFacts, '', facts)
  }

  const citationStyle: DocCitationStyle = options.citationStyle ?? 'inline'
  const docTitle = options.title ?? projectConfig?.title ?? null
  const errors: string[] = []
  const warnings: string[] = []
  const missingVaultRefs: Array<{ uri: string; id: string; file: string; line: number }> = []
  const draftAuthorityWarnings: Array<{ uri: string; id: string; title: string; file: string; line: number }> = []
  const unresolvedFacts: Array<{ key: string; file: string; line: number }> = []
  const missingDiagrams: Array<{ token: string; path: string; file: string; line: number; error: string }> = []
  const resolvedVaultMap = new Map<string, DocAssembleVaultRefRecord>()
  const resolvedDiagramMap = new Map<string, DocAssembleDiagramRecord>()

  const chunks: string[] = []
  let currentLine = 1

  if (options.includeFrontHeader !== false && docTitle) {
    const headerLines = [`# ${docTitle}`]
    if (projectConfig?.subtitle) {
      headerLines.push('', `> ${projectConfig.subtitle}`)
    }
    headerLines.push('')
    const headerBlock = `${headerLines.join('\n')}\n`
    chunks.push(headerBlock)
    currentLine += headerBlock.split('\n').length - 1
  }

  const sourceLineages: DocAssembleSourceLineage[] = []

  for (let idx = 0; idx < effectiveSources.length; idx += 1) {
    const src = effectiveSources[idx]!
    const { cleanRel, absPath } = await resolveSafeSandboxFile(sandboxRoot, src.path)
    let st
    try {
      st = await lstat(absPath)
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT' && src.optional) {
        warnings.push(`Skipped optional missing source: ${cleanRel}`)
        continue
      }
      throw new Error(`Modular source not found: ${cleanRel}`)
    }
    if (st.isSymbolicLink() || !(await isPathSafelyInsideRoot(sandboxRoot, absPath))) {
      throw new Error(`Refusing unsafe symlink source: ${cleanRel}`)
    }

    const rawBuf = await readFile(absPath)
    const sourceSha = sha256Hex(rawBuf)
    const processedLines: string[] = []

    // Direct `.diagram.json` modular source support (`kind: 'diagram'`)
    if (src.kind === 'diagram' && cleanRel.toLowerCase().endsWith('.json')) {
      try {
        const embedded = await resolveOrRenderDiagramEmbed({
          sandboxRoot,
          specRelPath: cleanRel,
          citedInFile: cleanRel,
          resolvedOutputRel,
          diagramCache: resolvedDiagramMap,
        })
        processedLines.push(embedded.markdown)
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err)
        missingDiagrams.push({
          token: `source:${cleanRel}`,
          path: cleanRel,
          file: cleanRel,
          line: 1,
          error: errMsg,
        })
        processedLines.push(`<!-- failed diagram source: ${cleanRel} -->`)
      }
    } else {
      const body = stripYamlFrontmatter(rawBuf.toString('utf8')).trimEnd()
      const rawLines = body.split('\n')

      let inFence = false
      for (let i = 0; i < rawLines.length; i += 1) {
        const srcLineNo = i + 1
        const line = rawLines[i]!
        if (FENCE_RE.test(line)) {
          inFence = !inFence
          processedLines.push(line)
          continue
        }
        if (inFence) {
          processedLines.push(line)
          continue
        }

        // 1. Interpolate {{fact.<key>}}
        let nextLine = line.replace(FACT_TOKEN_RE, (full, key: string) => {
          if (facts.has(key)) {
            return facts.get(key)!
          }
          unresolvedFacts.push({ key, file: cleanRel, line: srcLineNo })
          return full
        })

        // 2. Resolve {{diagram:<path/to/spec.diagram.json>}} (auto-renders SVG if stale/missing)
        const diagramMatches = [...nextLine.matchAll(DIAGRAM_EMBED_TOKEN_RE)]
        if (diagramMatches.length > 0) {
          let rebuilt = ''
          let lastIndex = 0
          for (const match of diagramMatches) {
            const fullToken = match[0]!
            const targetPath = match[1]!.trim()
            const startIdx = match.index ?? 0
            rebuilt += nextLine.slice(lastIndex, startIdx)
            try {
              const embedded = await resolveOrRenderDiagramEmbed({
                sandboxRoot,
                specRelPath: targetPath,
                citedInFile: cleanRel,
                resolvedOutputRel,
                diagramCache: resolvedDiagramMap,
              })
              rebuilt += embedded.markdown
            } catch (err) {
              const errMsg = err instanceof Error ? err.message : String(err)
              missingDiagrams.push({
                token: fullToken,
                path: targetPath,
                file: cleanRel,
                line: srcLineNo,
                error: errMsg,
              })
              rebuilt += fullToken
            }
            lastIndex = startIdx + fullToken.length
          }
          rebuilt += nextLine.slice(lastIndex)
          nextLine = rebuilt
        }

        // 3. Resolve ref://vault/<id>[#anchor]
        nextLine = nextLine.replace(VAULT_REF_URI_RE, (uri, id: string, anchor: string | undefined) => {
          const entry = vaultById.get(id)
          if (!entry) {
            missingVaultRefs.push({ uri, id, file: cleanRel, line: srcLineNo })
            return uri
          }
          const existingRec = resolvedVaultMap.get(id)
          if (existingRec) {
            if (!existingRec.citedIn.includes(cleanRel)) existingRec.citedIn.push(cleanRel)
          } else {
            resolvedVaultMap.set(id, {
              uri: anchor ? `ref://vault/${id}#${anchor}` : `ref://vault/${id}`,
              id: entry.id,
              ...(anchor ? { anchor } : {}),
              title: entry.title,
              vaultScope: entry.vaultScope,
              ...(entry.vaultFileId ? { vaultFileId: entry.vaultFileId } : {}),
              ...(entry.version ? { version: entry.version } : {}),
              authority: entry.authority,
              ...(entry.sha256 ? { sha256: entry.sha256 } : {}),
              citedIn: [cleanRel],
            })
          }
          if (entry.authority === 'internal_draft') {
            draftAuthorityWarnings.push({
              uri,
              id: entry.id,
              title: entry.title,
              file: cleanRel,
              line: srcLineNo,
            })
          }
          return formatVaultCitation(entry, anchor, citationStyle)
        })

        processedLines.push(nextLine)
      }
    }

    const sectionLines: string[] = []
    if (src.title) {
      const firstNonEmpty = processedLines.find((l) => l.trim().length > 0) ?? ''
      const alreadyHasHeading = /^#{1,6}\s+/.test(firstNonEmpty)
      if (!alreadyHasHeading) {
        const hashes = '#'.repeat(src.headingLevel ?? (docTitle ? 2 : 1))
        sectionLines.push(`${hashes} ${src.title}`, '')
      }
    }
    sectionLines.push(...processedLines)

    const sectionText = `${sectionLines.join('\n')}\n\n`
    const sectionLineCount = sectionLines.length
    const startLine = currentLine
    const endLine = startLine + Math.max(0, sectionLineCount - 1)
    chunks.push(sectionText)
    currentLine += sectionText.split('\n').length - 1

    sourceLineages.push({
      id: src.id ?? `src_${idx + 1}`,
      path: cleanRel,
      title: src.title ?? null,
      kind: src.kind,
      sha256: sourceSha,
      bytes: rawBuf.byteLength,
      startLine,
      endLine,
      lineCount: sectionLineCount,
      ...(src.owns ? { owns: src.owns } : {}),
      ...(src.refsOnly ? { refsOnly: src.refsOnly } : {}),
    })
  }

  // Append footnote reference section when citationStyle === 'footnote' and Vault refs were cited
  const resolvedVaultList = [...resolvedVaultMap.values()]
  if (citationStyle === 'footnote' && resolvedVaultList.length > 0) {
    const appendixLines = ['## 参考资料（个人空间只读引用）', '']
    for (const ref of resolvedVaultList) {
      const ver = ref.version ? `（${ref.version}）` : ''
      const auth = ref.authority === 'internal_draft' ? ' [内部草稿]' : ''
      appendixLines.push(`[^vault-${ref.id}]: ${ref.title}${ver}${auth} — \`ref://vault/${ref.id}\``)
    }
    appendixLines.push('')
    chunks.push(`${appendixLines.join('\n')}\n`)
  }

  const finalText = `${chunks.join('').trimEnd()}\n`
  const finalBuf = Buffer.from(finalText, 'utf8')
  const outputSha256 = sha256Hex(finalBuf)
  const totalLines = finalText.split('\n').length - 1

  for (const miss of missingVaultRefs) {
    const msg = `Dangling Vault reference '${miss.uri}' in ${miss.file}:${miss.line} (not declared in ${loadedVault?.path ?? VAULT_LINKS_FILENAME})`
    if (options.failOnMissingVaultRef !== false) errors.push(msg)
    else warnings.push(msg)
  }
  for (const draft of draftAuthorityWarnings) {
    const msg = `Cited Vault reference '${draft.uri}' (${draft.title}) has authority='internal_draft' at ${draft.file}:${draft.line}`
    if (options.failOnDraftVaultRef) errors.push(msg)
    else warnings.push(msg)
  }
  for (const uf of unresolvedFacts) {
    const msg = `Unresolved fact placeholder '{{fact.${uf.key}}}' at ${uf.file}:${uf.line}`
    if (options.failOnUnresolvedFact) errors.push(msg)
    else warnings.push(msg)
  }
  for (const md of missingDiagrams) {
    const msg = `Failed to render diagram embed '${md.token}' at ${md.file}:${md.line}: ${md.error}`
    if (options.failOnMissingDiagram !== false) errors.push(msg)
    else warnings.push(msg)
  }

  await writeAtomicUtf8(absOutputPath, finalText)

  const personaSummary: DocAssembleManifest['audiencePersona'] = projectConfig?.audiencePersona
    ? summarizePersona(projectConfig.audiencePersona)
    : undefined
  const resolvedDiagrams = [...resolvedDiagramMap.values()]

  const manifest: DocAssembleManifest = {
    version: 1,
    assembledAt: new Date().toISOString(),
    title: docTitle,
    projectConfigPath: loadedProject?.path ?? null,
    vaultLinksPath: loadedVault?.path ?? null,
    outputPath: resolvedOutputRel,
    outputSha256,
    bytes: finalBuf.byteLength,
    totalLines,
    citationStyle,
    sources: sourceLineages,
    vaultRefs: {
      resolved: resolvedVaultList,
      missing: missingVaultRefs,
      draftAuthorityWarnings,
    },
    ...(resolvedDiagrams.length > 0 ? { diagrams: resolvedDiagrams } : {}),
    ...(missingDiagrams.length > 0 ? { missingDiagrams } : {}),
    unresolvedFacts,
    ...(personaSummary ? { audiencePersona: personaSummary } : {}),
  }

  let writtenManifestRel: string | null = null
  if (options.writeManifest !== false) {
    const candidateManifestRel =
      options.manifestPath ?? projectConfig?.manifestPath ?? `${resolvedOutputRel}.manifest.json`
    const { cleanRel: mRel, absPath: absManifestPath } = await resolveSafeSandboxFile(
      sandboxRoot,
      candidateManifestRel,
    )
    await writeAtomicUtf8(absManifestPath, `${JSON.stringify(manifest, null, 2)}\n`)
    writtenManifestRel = mRel
  }

  return {
    ok: errors.length === 0,
    outputPath: resolvedOutputRel,
    manifestPath: writtenManifestRel,
    outputSha256,
    bytes: finalBuf.byteLength,
    totalLines,
    manifest,
    warnings,
    errors,
  }
}

function summarizePersona(p: AudiencePersonaCard): NonNullable<DocAssembleManifest['audiencePersona']> {
  return {
    ...(p.name ? { name: p.name } : {}),
    targetAudience: p.targetAudience,
    evaluators: p.evaluators,
    redLinesCount: p.redLines.length,
  }
}
