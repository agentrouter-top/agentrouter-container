// Main orchestrator for Zero-Python Deterministic Markdown + SVG -> Enterprise `.docx` Compiler.
// Supports inline Markdown, sandbox `.md` source files, automatic `runSandboxDocAssemble`
// pipeline (`assembleFirst: true` or auto-detected `doc-project.json`), optional `.docx`
// reference template margin/header/footer/theme/media inheritance, and atomic OOXML output.
import { createHash } from 'node:crypto'
import { lstat } from 'node:fs/promises'
import path from 'node:path'
import { runSandboxDocAssemble } from '../doc-assembler.ts'
import { DOC_PROJECT_FILENAME } from '../doc-engineering-types.ts'
import { writeZipEntries, type ZipEntry } from '../ooxml-zip-xml.ts'
import { assertPathSafelyInsideRoot } from '../path-safety.ts'
import { parseMarkdownToAst } from './markdown-parser.ts'
import {
  MINIMAL_1X1_PNG_BUFFER,
  detectImageFormat,
  fitImageEmuToPage,
  readImageDimensions,
} from './media-embed.ts'
import { renderDocumentXml, type ResolvedImageEmbed } from './ooxml-renderer.ts'
import {
  REL_TYPES,
  buildAppPropsXml,
  buildContentTypesXml,
  buildCorePropsXml,
  buildDocumentRelsXml,
  buildFooterXml,
  buildHeaderXml,
  buildNumberingXml,
  buildRootRelsXml,
  buildSettingsXml,
  buildStylesXml,
  getPresetStyleTokens,
  type ContentTypeOverride,
  type DocumentRelEntry,
} from './styles-and-parts.ts'
import {
  extractTemplateAssets,
  fileExistsInsideSandbox,
  mergeTemplateWithPresetStyles,
  readSafeBuffer,
  resolveSafeFile,
  writeAtomicBuffer,
  type InheritedTemplateAssets,
} from './template-inherit.ts'
import {
  DocBuildOptionsSchema,
  type DocBuildCover,
  type DocBuildResult,
  type EmbeddedMediaRecord,
  type PageLayoutConfig,
  type RunSandboxDocBuildInput,
} from './types.ts'

export * from './types.ts'
export { parseMarkdownToAst, extractFrontmatter, parseInlineRuns } from './markdown-parser.ts'
export { computeTableColWidthsTwips, measureVisualLineUnits } from './table-layout.ts'

const CONTENT_TYPES = {
  document: 'application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml',
  styles: 'application/vnd.openxmlformats-officedocument.wordprocessingml.styles+xml',
  numbering: 'application/vnd.openxmlformats-officedocument.wordprocessingml.numbering+xml',
  settings: 'application/vnd.openxmlformats-officedocument.wordprocessingml.settings+xml',
  header: 'application/vnd.openxmlformats-officedocument.wordprocessingml.header+xml',
  footer: 'application/vnd.openxmlformats-officedocument.wordprocessingml.footer+xml',
  theme: 'application/vnd.openxmlformats-officedocument.theme+xml',
  core: 'application/vnd.openxmlformats-package.core-properties+xml',
  app: 'application/vnd.openxmlformats-officedocument.extended-properties+xml',
} as const

export async function runSandboxDocBuild(
  rawInput: RunSandboxDocBuildInput,
): Promise<DocBuildResult> {
  const sandboxRoot = path.resolve(rawInput.sandboxDir)
  const opts = DocBuildOptionsSchema.parse(rawInput)
  const { cleanRel: outputRel, absPath: outputAbs } = await resolveSafeFile(
    sandboxRoot,
    opts.outputPath,
    'outputPath',
  )

  const warnings: string[] = []
  let assembledFrom: string | null = null
  let rawMarkdown = ''
  let imageBaseDir = sandboxRoot

  const shouldAutoAssemble =
    opts.assembleFirst ||
    (!opts.sourcePath &&
      opts.markdown === undefined &&
      (Boolean(opts.projectConfigPath) ||
        (await fileExistsInsideSandbox(sandboxRoot, DOC_PROJECT_FILENAME))))

  if (shouldAutoAssemble) {
    const assembled = await runSandboxDocAssemble({
      sandboxDir: sandboxRoot,
      projectConfigPath: opts.projectConfigPath,
    })
    if (!assembled.ok) {
      throw new Error(`Document assembly failed before .docx build: ${assembled.errors.join('; ')}`)
    }
    warnings.push(...assembled.warnings)
    const resolved = await resolveSafeFile(sandboxRoot, assembled.outputPath, 'assembled output')
    rawMarkdown = (await readSafeBuffer(sandboxRoot, resolved.absPath, 'assembled output')).toString('utf8')
    imageBaseDir = path.dirname(resolved.absPath)
    assembledFrom = assembled.outputPath
  } else if (opts.sourcePath) {
    const resolved = await resolveSafeFile(sandboxRoot, opts.sourcePath, 'sourcePath')
    rawMarkdown = (await readSafeBuffer(sandboxRoot, resolved.absPath, 'sourcePath')).toString('utf8')
    imageBaseDir = path.dirname(resolved.absPath)
  } else if (opts.markdown !== undefined) {
    rawMarkdown = opts.markdown
  } else {
    throw new Error(
      'Provide sourcePath, inline markdown, or a valid doc-project.json (with assembleFirst=true) to runSandboxDocBuild',
    )
  }

  let templateAssets: InheritedTemplateAssets | null = null
  let referenceTemplateUsed: string | null = null
  if (opts.referenceTemplatePath) {
    const tpl = await resolveSafeFile(sandboxRoot, opts.referenceTemplatePath, 'referenceTemplatePath')
    templateAssets = extractTemplateAssets(
      await readSafeBuffer(sandboxRoot, tpl.absPath, 'referenceTemplatePath'),
    )
    referenceTemplateUsed = tpl.cleanRel
  }

  const parsed = parseMarkdownToAst(rawMarkdown, { hrAsPageBreak: opts.hrAsPageBreak })
  const presetTokens = getPresetStyleTokens(opts.preset)
  const layout: PageLayoutConfig = {
    ...presetTokens.defaultPageLayout,
    ...(templateAssets?.layoutOverride ?? {}),
  }

  const firstHeading = parsed.blocks.find((b) => b.kind === 'heading')?.text
  const docTitle = opts.title ?? parsed.frontmatter.title ?? firstHeading ?? '未命名文档'

  let coverConfig: DocBuildCover | null = null
  if (opts.cover === true) {
    coverConfig = { ...parsed.frontmatter, title: docTitle }
  } else if (opts.cover && typeof opts.cover === 'object') {
    coverConfig = { ...parsed.frontmatter, ...opts.cover, title: opts.cover.title ?? docTitle }
  }

  const docRels: DocumentRelEntry[] = []
  let nextRelNum = 1
  const allocRelId = (): string => `rId${nextRelNum++}`

  docRels.push({ id: allocRelId(), type: REL_TYPES.styles, target: 'styles.xml' })
  docRels.push({ id: allocRelId(), type: REL_TYPES.numbering, target: 'numbering.xml' })
  docRels.push({ id: allocRelId(), type: REL_TYPES.settings, target: 'settings.xml' })

  const extraEntries: ZipEntry[] = []
  const usedArchivePaths = new Set<string>([
    '[Content_Types].xml',
    '_rels/.rels',
    'word/document.xml',
    'word/_rels/document.xml.rels',
    'word/styles.xml',
    'word/numbering.xml',
    'word/settings.xml',
    'docProps/core.xml',
    'docProps/app.xml',
  ])
  const overrides: ContentTypeOverride[] = [
    { partName: '/word/document.xml', contentType: CONTENT_TYPES.document },
    { partName: '/word/styles.xml', contentType: CONTENT_TYPES.styles },
    { partName: '/word/numbering.xml', contentType: CONTENT_TYPES.numbering },
    { partName: '/word/settings.xml', contentType: CONTENT_TYPES.settings },
    { partName: '/docProps/core.xml', contentType: CONTENT_TYPES.core },
    { partName: '/docProps/app.xml', contentType: CONTENT_TYPES.app },
  ]

  if (templateAssets) {
    for (const entry of templateAssets.preservedEntries) {
      if (usedArchivePaths.has(entry.name)) continue
      usedArchivePaths.add(entry.name)
      extraEntries.push(entry)
      if (/^word\/header\d*\.xml$/i.test(entry.name)) {
        overrides.push({ partName: `/${entry.name}`, contentType: CONTENT_TYPES.header })
      } else if (/^word\/footer\d*\.xml$/i.test(entry.name)) {
        overrides.push({ partName: `/${entry.name}`, contentType: CONTENT_TYPES.footer })
      } else if (/^word\/theme\/.+\.xml$/i.test(entry.name)) {
        overrides.push({ partName: `/${entry.name}`, contentType: CONTENT_TYPES.theme })
      }
    }
    for (const themeTarget of templateAssets.themeTargets) {
      docRels.push({ id: allocRelId(), type: REL_TYPES.theme, target: themeTarget })
    }
  }

  const hfCfg = opts.headerFooter
  const customHeaderText = (hfCfg?.headerText ?? parsed.frontmatter.headerText)?.trim() || undefined
  const customFooterText = hfCfg?.footerText ?? parsed.frontmatter.footerText
  const showPageNumbers = hfCfg?.showPageNumbers ?? true
  const differentFirstPage = hfCfg?.differentFirstPage ?? Boolean(coverConfig)

  let headerRelId: string | null = null
  const skipDefaultGovHeader =
    opts.preset === 'gov_formal' && !customHeaderText && !templateAssets?.headerTarget
  if (templateAssets?.headerTarget && !customHeaderText) {
    headerRelId = allocRelId()
    docRels.push({ id: headerRelId, type: REL_TYPES.header, target: templateAssets.headerTarget })
  } else if (!skipDefaultGovHeader) {
    const headerArchive = usedArchivePaths.has('word/header1.xml')
      ? 'word/header-docbuild.xml'
      : 'word/header1.xml'
    headerRelId = allocRelId()
    docRels.push({ id: headerRelId, type: REL_TYPES.header, target: headerArchive.slice('word/'.length) })
    usedArchivePaths.add(headerArchive)
    extraEntries.push({
      name: headerArchive,
      data: Buffer.from(buildHeaderXml(opts.preset, customHeaderText ?? docTitle), 'utf8'),
    })
    overrides.push({ partName: `/${headerArchive}`, contentType: CONTENT_TYPES.header })
  }

  let footerRelId: string | null = null
  if (templateAssets?.footerTarget && !customFooterText && hfCfg?.showPageNumbers === undefined) {
    footerRelId = allocRelId()
    docRels.push({ id: footerRelId, type: REL_TYPES.footer, target: templateAssets.footerTarget })
  } else if (customFooterText || showPageNumbers) {
    const footerArchive = usedArchivePaths.has('word/footer1.xml')
      ? 'word/footer-docbuild.xml'
      : 'word/footer1.xml'
    footerRelId = allocRelId()
    docRels.push({ id: footerRelId, type: REL_TYPES.footer, target: footerArchive.slice('word/'.length) })
    usedArchivePaths.add(footerArchive)
    extraEntries.push({
      name: footerArchive,
      data: Buffer.from(buildFooterXml(opts.preset, customFooterText, showPageNumbers), 'utf8'),
    })
    overrides.push({ partName: `/${footerArchive}`, contentType: CONTENT_TYPES.footer })
  }

  const hyperlinkMap = new Map<string, string>()
  const registerHyperlink = (url: string): string => {
    const existing = hyperlinkMap.get(url)
    if (existing) return existing
    const id = allocRelId()
    hyperlinkMap.set(url, id)
    docRels.push({ id, type: REL_TYPES.hyperlink, target: url, targetMode: 'External' })
    return id
  }

  let svgFallbackRelId: string | null = null
  const ensureSvgFallbackRel = (): string => {
    if (svgFallbackRelId) return svgFallbackRelId
    const fallbackPath = 'word/media/docbuild-svg-fallback-1x1.png'
    svgFallbackRelId = allocRelId()
    docRels.push({ id: svgFallbackRelId, type: REL_TYPES.image, target: fallbackPath.slice('word/'.length) })
    usedArchivePaths.add(fallbackPath)
    extraEntries.push({ name: fallbackPath, data: MINIMAL_1X1_PNG_BUFFER })
    return svgFallbackRelId
  }

  const embeddedMedia: EmbeddedMediaRecord[] = []
  let mediaSeq = 1

  const resolveImage = async (
    src: string,
    alt: string,
    diagramNumber: number,
  ): Promise<ResolvedImageEmbed | null> => {
    const trimmed = src.trim()
    if (/^https?:\/\//i.test(trimmed) || /^data:/i.test(trimmed)) {
      warnings.push(`Skipped non-local image reference: ${trimmed}`)
      return null
    }
    if (trimmed.includes('\0') || /^[a-zA-Z]:/.test(trimmed) || path.isAbsolute(trimmed)) {
      throw new Error(`Unsafe absolute image path is not allowed: ${JSON.stringify(src)}`)
    }

    const candidateFromBase = path.resolve(imageBaseDir, trimmed)
    await assertPathSafelyInsideRoot(sandboxRoot, candidateFromBase)

    let targetAbs = candidateFromBase
    let exists = await lstat(targetAbs)
      .then((s) => !s.isSymbolicLink() && s.isFile())
      .catch(() => false)

    if (!exists && imageBaseDir !== sandboxRoot) {
      const candidateFromRoot = path.resolve(sandboxRoot, trimmed)
      await assertPathSafelyInsideRoot(sandboxRoot, candidateFromRoot)
      const rootExists = await lstat(candidateFromRoot)
        .then((s) => !s.isSymbolicLink() && s.isFile())
        .catch(() => false)
      if (rootExists) {
        targetAbs = candidateFromRoot
        exists = true
      }
    }

    if (!exists) {
      warnings.push(`Referenced local image not found in sandbox: ${trimmed}`)
      return null
    }

    const format = detectImageFormat(targetAbs)
    if (!format) {
      warnings.push(`Unsupported image format for embedding (only svg/png/jpg): ${trimmed}`)
      return null
    }

    const imgBuf = await readSafeBuffer(sandboxRoot, targetAbs, `image "${trimmed}"`)
    const { widthPx, heightPx } = readImageDimensions(imgBuf, format)
    const { widthEmu, heightEmu } = fitImageEmuToPage(widthPx, heightPx, layout)
    const ext = format === 'jpeg' ? 'jpg' : format
    let archivePath = `word/media/img-${mediaSeq++}.${ext}`
    while (usedArchivePaths.has(archivePath)) archivePath = `word/media/img-${mediaSeq++}.${ext}`
    const relId = allocRelId()
    docRels.push({ id: relId, type: REL_TYPES.image, target: archivePath.slice('word/'.length) })
    usedArchivePaths.add(archivePath)
    extraEntries.push({ name: archivePath, data: imgBuf })

    const fallbackId = format === 'svg' ? ensureSvgFallbackRel() : undefined
    embeddedMedia.push({
      sourcePath: path.relative(sandboxRoot, targetAbs).replace(/\\/g, '/'),
      archivePath,
      relId,
      format,
      widthPx,
      heightPx,
      widthEmu,
      heightEmu,
      caption: alt ? `图 ${diagramNumber}：${alt}` : `图 ${diagramNumber}`,
    })
    return { format, relId, svgFallbackRelId: fallbackId, archivePath, widthEmu, heightEmu }
  }

  const { documentXml, stats, orderedListCount } = await renderDocumentXml({
    preset: opts.preset,
    blocks: parsed.blocks,
    layout,
    cover: coverConfig,
    includeToc: opts.includeToc,
    tocTitle: opts.tocTitle,
    headerRelId,
    footerRelId,
    differentFirstPage,
    registerHyperlink,
    resolveImage,
  })

  const createdIso = new Date().toISOString()
  const presetStylesXml = buildStylesXml(opts.preset)
  const finalStylesXml = templateAssets?.stylesXml
    ? mergeTemplateWithPresetStyles(templateAssets.stylesXml, presetStylesXml)
    : presetStylesXml
  const docxBuf = writeZipEntries([
    { name: '[Content_Types].xml', data: Buffer.from(buildContentTypesXml({ overrides }), 'utf8') },
    { name: '_rels/.rels', data: Buffer.from(buildRootRelsXml(), 'utf8') },
    { name: 'word/document.xml', data: Buffer.from(documentXml, 'utf8') },
    { name: 'word/_rels/document.xml.rels', data: Buffer.from(buildDocumentRelsXml(docRels), 'utf8') },
    { name: 'word/styles.xml', data: Buffer.from(finalStylesXml, 'utf8') },
    { name: 'word/numbering.xml', data: Buffer.from(buildNumberingXml(opts.preset, orderedListCount), 'utf8') },
    { name: 'word/settings.xml', data: Buffer.from(buildSettingsXml({ hasToc: opts.includeToc }), 'utf8') },
    {
      name: 'docProps/core.xml',
      data: Buffer.from(
        buildCorePropsXml({
          title: docTitle,
          author: coverConfig?.author ?? parsed.frontmatter.author,
          createdIso,
        }),
        'utf8',
      ),
    },
    { name: 'docProps/app.xml', data: Buffer.from(buildAppPropsXml(), 'utf8') },
    ...extraEntries,
  ])

  await writeAtomicBuffer(outputAbs, docxBuf)
  return {
    built: true,
    outputPath: outputRel,
    sha256: createHash('sha256').update(docxBuf).digest('hex'),
    bytes: docxBuf.byteLength,
    preset: opts.preset,
    assembledFrom,
    referenceTemplateUsed,
    stats,
    embeddedMedia,
    warnings,
    nextRecommendedTool: 'container_office_render_verify',
  }
}
