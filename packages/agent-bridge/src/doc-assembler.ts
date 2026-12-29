// Layer 1 + Layer 2 + Layer 3 Platform Native Modular Document Assembler (`doc_assemble`).
// Deterministic 0-token TypeScript build primitive composing `doc-assembler-helpers.ts`:
//   - Reads optional flexible `doc-project.json` OR explicit `sources[]`
//   - Loads Personal Vault read-only links (`vault-links.json`) and resolves `ref://vault/<id>[#anchor]`
//   - Interpolates shared `{{fact.<key>}}` tokens outside nested fenced code blocks
//   - Emits assembled Markdown + deterministic Build Manifest with per-source SHA-256 lineage & line map
import { lstat, readFile } from 'node:fs/promises'
import path from 'node:path'
import {
  DOC_PROJECT_FILENAME,
  VAULT_LINKS_FILENAME,
  type DocAssembleDiagramRecord,
  type DocAssembleManifest,
  type DocAssembleResult,
  type DocAssembleSourceLineage,
  type DocDataSource,
  type DocAssembleVaultRefRecord,
  type DocCitationStyle,
  type DocSourceEntry,
  type VaultLinkEntry,
} from './doc-engineering-types.ts'
import {
  COMPLIANCE_MATRIX_TOKEN_RE,
  DATA_TABLE_TOKEN_RE,
  DATA_TOKEN_RE,
  loadMasterDocYamlAsProjectConfig,
  loadSandboxDataBindings,
  renderMarkdownDataTable,
} from './doc-data-sources.ts'
import {
  DEFAULT_REQUIREMENTS_LEDGER_PATH,
  loadRequirementsLedger,
  renderComplianceMatrixMarkdown,
} from './facts-ledger/requirements.ts'
import { DEFAULT_FACTS_LEDGER_PATH, loadFactsLedger } from './facts-ledger/store.ts'
import { isPathSafelyInsideRoot } from './path-safety.ts'
import {
  assertCleanRelativePath,
  flattenFactObject,
  formatVaultCitation,
  loadDocProjectConfig,
  loadFactsFromFile,
  loadVaultLinks,
  resolveOrRenderDiagramEmbed,
  resolveSafeSandboxFile,
  sha256Hex,
  stepMarkdownFenceState,
  stripYamlFrontmatter,
  summarizePersona,
  writeAtomicUtf8,
  type MarkdownFenceState,
} from './doc-assembler-helpers.ts'

export { loadDocProjectConfig, loadFactsFromFile, loadVaultLinks, resolveSafeSandboxFile } from './doc-assembler-helpers.ts'

const FACT_TOKEN_RE = /\{\{\s*fact\.([\u4e00-\u9fffA-Za-z0-9_.-]+)\s*\}\}/g
export const DIAGRAM_EMBED_TOKEN_RE = /\{\{\s*diagram\s*:\s*([^}\s][^}]*?)\s*\}\}/g
export const VAULT_REF_URI_RE = /ref:\/\/vault\/([A-Za-z0-9._-]+)(?:#([A-Za-z0-9._\-\u4e00-\u9fff/]+))?/g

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
  failOnUnresolvedData?: boolean
  dataFiles?: readonly string[]
  dataSources?: readonly DocDataSource[]
  requirementsPath?: string
  complianceMatrixOutputPath?: string
}

export async function runSandboxDocAssemble(options: DocAssembleOptions): Promise<DocAssembleResult> {
  const sandboxRoot = path.resolve(options.sandboxDir)
  const isYamlCfg = Boolean(options.projectConfigPath && /\.ya?ml$/i.test(options.projectConfigPath))
  const loadedProject = isYamlCfg
    ? await loadMasterDocYamlAsProjectConfig(sandboxRoot, options.projectConfigPath)
    : (await loadDocProjectConfig(sandboxRoot, options.projectConfigPath)) ??
      (options.projectConfigPath ? null : await loadMasterDocYamlAsProjectConfig(sandboxRoot))
  const projectConfig = loadedProject?.config ?? null

  const effectiveSources: DocSourceEntry[] =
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

  if (effectiveSources.length === 0) {
    throw new Error(`No sources specified and ${options.projectConfigPath ?? DOC_PROJECT_FILENAME} was not found in sandbox`)
  }

  const resolvedOutputRel = assertCleanRelativePath(
    options.outputPath ?? projectConfig?.outputPath ?? 'deliverables/assembled.md',
  )
  const { absPath: absOutputPath } = await resolveSafeSandboxFile(sandboxRoot, resolvedOutputRel)

  const vaultLinksTarget = options.vaultLinksPath ?? projectConfig?.vaultLinksPath
  const loadedVault = await loadVaultLinks(sandboxRoot, vaultLinksTarget)
  const vaultById = loadedVault?.byId ?? new Map<string, VaultLinkEntry>()

  const facts = new Map<string, string>()
  const loadedFactsLedger = await loadFactsLedger(sandboxRoot, DEFAULT_FACTS_LEDGER_PATH).catch(() => null)
  if (loadedFactsLedger?.exists) {
    for (const f of loadedFactsLedger.ledger.facts) facts.set(f.key, f.value)
  }
  if (projectConfig) {
    flattenFactObject(projectConfig.facts, '', facts)
    for (const fPath of projectConfig.factsFiles) await loadFactsFromFile(sandboxRoot, fPath, facts)
  }
  if (options.extraFacts) flattenFactObject(options.extraFacts, '', facts)
  const dataBindings = await loadSandboxDataBindings({
    sandboxRoot,
    dataFiles: [...(projectConfig?.dataFiles ?? []), ...(options.dataFiles ?? [])],
    dataSources: [...(projectConfig?.dataSources ?? []), ...(options.dataSources ?? [])],
  })
  const loadedReqs = await loadRequirementsLedger(
    sandboxRoot,
    options.requirementsPath ?? projectConfig?.requirementsPath ?? DEFAULT_REQUIREMENTS_LEDGER_PATH,
  ).catch(() => null)

  const citationStyle: DocCitationStyle = options.citationStyle ?? 'inline'
  const docTitle = options.title ?? projectConfig?.title ?? null
  const errors: string[] = []
  const warnings: string[] = []
  const missingVaultRefs: Array<{ uri: string; id: string; file: string; line: number }> = []
  const draftAuthorityWarnings: Array<{ uri: string; id: string; title: string; file: string; line: number }> = []
  const unresolvedFacts: Array<{ key: string; file: string; line: number }> = []
  const unresolvedDataRefs: Array<{ token: string; file: string; line: number }> = []
  let complianceMatrixEmbedded = false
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

    if (src.kind === 'diagram' && cleanRel.toLowerCase().endsWith('.json')) {
      try {
        const embedded = await resolveOrRenderDiagramEmbed({
          sandboxRoot,
          specRelPath: cleanRel,
          citedInFile: cleanRel,
          resolvedOutputRel,
          diagramCache: resolvedDiagramMap,
          facts,
          dataScalars: dataBindings.scalars,
        })
        processedLines.push(embedded.markdown)
      } catch (err) {
        const errMsg = err instanceof Error ? err.message : String(err)
        missingDiagrams.push({ token: `source:${cleanRel}`, path: cleanRel, file: cleanRel, line: 1, error: errMsg })
        processedLines.push(`<!-- failed diagram source: ${cleanRel} -->`)
      }
    } else {
      const body = stripYamlFrontmatter(rawBuf.toString('utf8')).trimEnd()
      const rawLines = body.split('\n')
      const fenceState: MarkdownFenceState = { inFence: false, char: '', len: 0 }

      for (let i = 0; i < rawLines.length; i += 1) {
        const srcLineNo = i + 1
        const line = rawLines[i]!
        if (stepMarkdownFenceState(line, fenceState)) {
          processedLines.push(line)
          continue
        }

        let nextLine = line.replace(FACT_TOKEN_RE, (full, key: string) => {
          if (facts.has(key)) return facts.get(key)!
          unresolvedFacts.push({ key, file: cleanRel, line: srcLineNo })
          return full
        })
        nextLine = nextLine.replace(new RegExp(DATA_TOKEN_RE.source, DATA_TOKEN_RE.flags), (full, key: string) => {
          if (dataBindings.scalars.has(key)) return dataBindings.scalars.get(key)!
          if (facts.has(key)) return facts.get(key)!
          unresolvedDataRefs.push({ token: full, file: cleanRel, line: srcLineNo })
          return full
        })
        nextLine = nextLine.replace(
          new RegExp(DATA_TABLE_TOKEN_RE.source, DATA_TABLE_TOKEN_RE.flags),
          (full, name: string, colsRaw?: string) => {
            const tbl = dataBindings.tables.get(name)
            if (!tbl) {
              unresolvedDataRefs.push({ token: full, file: cleanRel, line: srcLineNo })
              return full
            }
            const cols = colsRaw ? colsRaw.split(",").map((c) => c.trim()).filter(Boolean) : undefined
            return renderMarkdownDataTable(tbl, cols)
          },
        )
        nextLine = nextLine.replace(
          new RegExp(COMPLIANCE_MATRIX_TOKEN_RE.source, COMPLIANCE_MATRIX_TOKEN_RE.flags),
          (full, argRaw?: string) => {
            if (!loadedReqs?.exists) {
              unresolvedDataRefs.push({ token: full, file: cleanRel, line: srcLineNo })
              return full
            }
            const arg = (argRaw ?? "").trim()
            complianceMatrixEmbedded = true
            return renderComplianceMatrixMarkdown(loadedReqs.ledger.requirements, {
              mandatoryOnly: arg === "mandatory",
              category: arg.startsWith("category=") ? arg.slice("category=".length).trim() : undefined,
            }).trimEnd()
          },
        )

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
                facts,
                dataScalars: dataBindings.scalars,
              })
              rebuilt += embedded.markdown
            } catch (err) {
              const errMsg = err instanceof Error ? err.message : String(err)
              missingDiagrams.push({ token: fullToken, path: targetPath, file: cleanRel, line: srcLineNo, error: errMsg })
              rebuilt += fullToken
            }
            lastIndex = startIdx + fullToken.length
          }
          rebuilt += nextLine.slice(lastIndex)
          nextLine = rebuilt
        }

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
            draftAuthorityWarnings.push({ uri, id: entry.id, title: entry.title, file: cleanRel, line: srcLineNo })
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
    vaultRefs: { resolved: resolvedVaultList, missing: missingVaultRefs, draftAuthorityWarnings },
    ...(resolvedDiagrams.length > 0 ? { diagrams: resolvedDiagrams } : {}),
    ...(missingDiagrams.length > 0 ? { missingDiagrams } : {}),
    unresolvedFacts,
    ...(dataBindings.sources.length > 0 ? { dataSources: dataBindings.sources } : {}),
    ...(unresolvedDataRefs.length > 0 ? { unresolvedDataRefs } : {}),
    ...(complianceMatrixEmbedded ? { complianceMatrixEmbedded: true } : {}),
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
