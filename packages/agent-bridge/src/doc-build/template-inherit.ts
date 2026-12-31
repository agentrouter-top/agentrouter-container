// Sandbox File Safety Helpers & Reference `.docx` Template Asset Inheritance.
// Safely reads/writes files strictly inside `<sandboxDir>` and extracts page layout
// (`pgSz`/`pgMar`), headers/footers, themes, and media assets from a reference `.docx`.
import { randomUUID } from 'node:crypto'
import { lstat, mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import path from 'node:path'
import {
  firstChildElement,
  getAttr,
  parseXmlDocument,
  readZipEntries,
  type ZipEntry,
} from '../ooxml-zip-xml.ts'
import { assertPathSafelyInsideRoot, isPathSafelyInsideRoot } from '../path-safety.ts'
import type { PageLayoutConfig } from './types.ts'

export function assertCleanRelativePath(raw: string, label: string): string {
  const trimmed = raw.trim()
  if (!trimmed || trimmed.includes('\0') || /^[a-zA-Z]:/.test(trimmed) || path.isAbsolute(trimmed)) {
    throw new Error(`${label} must be a relative path inside project sandbox: ${JSON.stringify(raw)}`)
  }
  const segments = trimmed.split(/[\\/]+/).filter(Boolean)
  if (segments.length === 0 || segments.some((s) => s === '..')) {
    throw new Error(`Path traversal is not allowed in ${label}: ${JSON.stringify(raw)}`)
  }
  return trimmed.replace(/\\/g, '/')
}

export async function resolveSafeFile(
  sandboxRoot: string,
  relPath: string,
  label: string,
): Promise<{ cleanRel: string; absPath: string }> {
  const cleanRel = assertCleanRelativePath(relPath, label)
  const absPath = path.resolve(sandboxRoot, cleanRel)
  await assertPathSafelyInsideRoot(sandboxRoot, absPath)
  return { cleanRel, absPath }
}

export async function readSafeBuffer(
  sandboxRoot: string,
  absPath: string,
  label: string,
): Promise<Buffer> {
  await assertPathSafelyInsideRoot(sandboxRoot, absPath)
  const st = await lstat(absPath)
  if (st.isSymbolicLink() || !(await isPathSafelyInsideRoot(sandboxRoot, absPath))) {
    throw new Error(`Refusing unsafe symlink for ${label}: ${absPath}`)
  }
  return readFile(absPath)
}

export async function fileExistsInsideSandbox(sandboxRoot: string, relPath: string): Promise<boolean> {
  try {
    const { absPath } = await resolveSafeFile(sandboxRoot, relPath, 'path')
    const st = await lstat(absPath)
    return !st.isSymbolicLink() && st.isFile()
  } catch {
    return false
  }
}

export async function writeAtomicBuffer(absPath: string, data: Buffer): Promise<void> {
  await mkdir(path.dirname(absPath), { recursive: true })
  const tmpPath = `${absPath}.tmp.${process.pid}.${Date.now()}.${randomUUID().slice(0, 6)}`
  await writeFile(tmpPath, data)
  await rename(tmpPath, absPath)
}

export interface InheritedTemplateAssets {
  layoutOverride: Partial<PageLayoutConfig>
  preservedEntries: ZipEntry[]
  headerTarget: string | null
  footerTarget: string | null
  themeTargets: string[]
  stylesXml: string | null
}

const HEADING_STYLE_ID_RE = /^Heading([1-4])$/i
const HEADING_STYLE_NAME_RE = /^(?:heading|标题)\s*([1-4])$/i

/**
 * Strips any `<w:numPr>` auto-numbering from `Heading1..4` style definitions in an inherited
 * `word/styles.xml` so reference templates never inject broken or duplicate auto-numbers onto
 * explicit heading text, while preserving (or ensuring) `<w:outlineLvl w:val="0..3"/>`.
 */
export function sanitizeTemplateStylesXml(stylesXml: string): string {
  return stylesXml.replace(/<w:style\b[^>]*>[\s\S]*?<\/w:style>/g, (styleBlock) => {
    const idMatch = styleBlock.match(/\bw:styleId="([^"]+)"/)
    const nameMatch = styleBlock.match(/<w:name\b[^>]*\bw:val="([^"]+)"/)
    const levelFromId = idMatch ? HEADING_STYLE_ID_RE.exec(idMatch[1]!)?.[1] : undefined
    const levelFromName = nameMatch ? HEADING_STYLE_NAME_RE.exec(nameMatch[1]!)?.[1] : undefined
    const headingLevelStr = levelFromId ?? levelFromName
    if (!headingLevelStr) return styleBlock

    const outlineLvl = Math.max(0, Math.min(3, parseInt(headingLevelStr, 10) - 1))
    let cleaned = styleBlock
      .replace(/<w:numPr\b[^>]*>[\s\S]*?<\/w:numPr>/g, '')
      .replace(/<w:numPr\b[^>]*\/>/g, '')

    if (!/<w:outlineLvl\b[^>]*\/>/.test(cleaned)) {
      if (/<\/w:pPr>/.test(cleaned)) {
        cleaned = cleaned.replace(/<\/w:pPr>/, `<w:outlineLvl w:val="${outlineLvl}"/></w:pPr>`)
      } else if (/<w:pPr\s*\/>/.test(cleaned)) {
        cleaned = cleaned.replace(
          /<w:pPr\s*\/>/,
          `<w:pPr><w:outlineLvl w:val="${outlineLvl}"/></w:pPr>`,
        )
      } else if (/<w:rPr\b/.test(cleaned)) {
        cleaned = cleaned.replace(
          /<w:rPr\b/,
          `<w:pPr><w:outlineLvl w:val="${outlineLvl}"/></w:pPr><w:rPr`,
        )
      } else {
        cleaned = cleaned.replace(
          /<\/w:style>/,
          `<w:pPr><w:outlineLvl w:val="${outlineLvl}"/></w:pPr></w:style>`,
        )
      }
    }
    return cleaned
  })
}

/**
 * Merges a sanitized template `word/styles.xml` with fallback `doc-build` preset styles so any
 * styleId referenced by `ooxml-renderer.ts` (e.g. `Heading1..4`, `Quote`, `CodeBlock`, `Caption`,
 * `TOC1..3`, `Hyperlink`) is always defined even for minimal templates.
 */
export function mergeTemplateWithPresetStyles(
  templateStylesXml: string,
  presetStylesXml: string,
): string {
  const sanitized = sanitizeTemplateStylesXml(templateStylesXml)
  const existingIds = new Set<string>()
  for (const m of sanitized.matchAll(/<w:style\b[^>]*\bw:styleId="([^"]+)"/g)) {
    existingIds.add(m[1]!.toLowerCase())
  }
  const missingBlocks: string[] = []
  for (const m of presetStylesXml.matchAll(/<w:style\b[^>]*>[\s\S]*?<\/w:style>/g)) {
    const idMatch = m[0].match(/\bw:styleId="([^"]+)"/)
    if (idMatch && !existingIds.has(idMatch[1]!.toLowerCase())) {
      missingBlocks.push(`  ${m[0]}`)
    }
  }
  if (missingBlocks.length === 0) return sanitized
  const closeIdx = sanitized.lastIndexOf('</w:styles>')
  if (closeIdx === -1) return sanitized
  return `${sanitized.slice(0, closeIdx)}${missingBlocks.join('\n')}\n${sanitized.slice(closeIdx)}`
}

function parseIntAttr(val: string | undefined): number | undefined {
  if (!val || !/^\d+$/.test(val)) return undefined
  const n = parseInt(val, 10)
  return Number.isFinite(n) && n > 0 ? n : undefined
}

export function extractTemplateAssets(templateBuf: Buffer): InheritedTemplateAssets {
  const entries = readZipEntries(templateBuf)
  const entryMap = new Map(entries.map((e) => [e.name, e.data]))
  const layoutOverride: Partial<PageLayoutConfig> = {}

  const docBuf = entryMap.get('word/document.xml')
  if (docBuf) {
    try {
      const root = parseXmlDocument(docBuf.toString('utf8'))
      const body = firstChildElement(root, 'body')
      const sectPr = body ? firstChildElement(body, 'sectPr') : undefined
      if (sectPr) {
        const pgSz = firstChildElement(sectPr, 'pgSz')
        if (pgSz) {
          const w = parseIntAttr(getAttr(pgSz, 'w'))
          const h = parseIntAttr(getAttr(pgSz, 'h'))
          const orient = getAttr(pgSz, 'orient')
          if (w) layoutOverride.widthTwips = w
          if (h) layoutOverride.heightTwips = h
          if (orient === 'landscape' || orient === 'portrait') layoutOverride.orient = orient
        }
        const pgMar = firstChildElement(sectPr, 'pgMar')
        if (pgMar) {
          const top = parseIntAttr(getAttr(pgMar, 'top'))
          const bottom = parseIntAttr(getAttr(pgMar, 'bottom'))
          const left = parseIntAttr(getAttr(pgMar, 'left'))
          const right = parseIntAttr(getAttr(pgMar, 'right'))
          const header = parseIntAttr(getAttr(pgMar, 'header'))
          const footer = parseIntAttr(getAttr(pgMar, 'footer'))
          if (top) layoutOverride.topTwips = top
          if (bottom) layoutOverride.bottomTwips = bottom
          if (left) layoutOverride.leftTwips = left
          if (right) layoutOverride.rightTwips = right
          if (header) layoutOverride.headerTwips = header
          if (footer) layoutOverride.footerTwips = footer
        }
      }
    } catch {
      // Fall back to preset defaults if template XML is partial.
    }
  }

  const preservedEntries: ZipEntry[] = []
  let headerTarget: string | null = null
  let footerTarget: string | null = null
  const themeTargets: string[] = []

  for (const entry of entries) {
    const isHeader = /^word\/header\d*\.xml$/i.test(entry.name)
    const isFooter = /^word\/footer\d*\.xml$/i.test(entry.name)
    const isHfRel = /^word\/_rels\/(?:header|footer)\d*\.xml\.rels$/i.test(entry.name)
    const isTheme = /^word\/theme\/.+\.xml$/i.test(entry.name)
    const isMedia = entry.name.startsWith('word/media/')
    if (isHeader || isFooter || isHfRel || isTheme || isMedia) {
      preservedEntries.push({ name: entry.name, data: Buffer.from(entry.data) })
      if (isHeader && !headerTarget) headerTarget = entry.name.slice('word/'.length)
      if (isFooter && !footerTarget) footerTarget = entry.name.slice('word/'.length)
      if (isTheme) themeTargets.push(entry.name.slice('word/'.length))
    }
  }

  let stylesXml: string | null = null
  const rawStylesBuf = entryMap.get('word/styles.xml')
  if (rawStylesBuf) {
    try {
      const sanitized = sanitizeTemplateStylesXml(rawStylesBuf.toString('utf8'))
      parseXmlDocument(sanitized)
      stylesXml = sanitized
    } catch {
      stylesXml = null
    }
  }

  return { layoutOverride, preservedEntries, headerTarget, footerTarget, themeTargets, stylesXml }
}
