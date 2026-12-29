// Standards-compliant OOXML Package Parts Generator for Enterprise `.docx` Output:
// `[Content_Types].xml`, `_rels/.rels`, `word/_rels/document.xml.rels`, `word/styles.xml`,
// `word/numbering.xml`, `word/settings.xml`, `word/header1.xml`, `word/footer1.xml`,
// `docProps/core.xml`, and `docProps/app.xml`.
import {
  REL_TYPES,
  XML_HEADER,
  escapeXml,
  escapeXmlAttr,
  getPresetStyleTokens,
  rFontsXml,
} from './presets.ts'
import type { DocBuildPreset } from './types.ts'

export {
  REL_TYPES,
  XML_HEADER,
  escapeXml,
  escapeXmlAttr,
  getPresetStyleTokens,
  rFontsXml,
  type PresetStyleTokens,
} from './presets.ts'

export interface DocumentRelEntry {
  id: string
  type: string
  target: string
  targetMode?: 'External'
}

export interface ContentTypeOverride {
  partName: string
  contentType: string
}

export function buildContentTypesXml(opts: {
  extraDefaults?: Array<{ extension: string; contentType: string }>
  overrides: readonly ContentTypeOverride[]
}): string {
  const defaults = new Map<string, string>([
    ['rels', 'application/vnd.openxmlformats-package.relationships+xml'],
    ['xml', 'application/xml'],
    ['png', 'image/png'],
    ['jpeg', 'image/jpeg'],
    ['jpg', 'image/jpeg'],
    ['svg', 'image/svg+xml'],
    ['emf', 'image/x-emf'],
    ['wmf', 'image/x-wmf'],
    ['gif', 'image/gif'],
    ['webp', 'image/webp'],
  ])
  for (const extra of opts.extraDefaults ?? []) {
    defaults.set(extra.extension.toLowerCase(), extra.contentType)
  }

  const defaultLines = [...defaults.entries()].map(
    ([ext, ct]) => `  <Default Extension="${escapeXmlAttr(ext)}" ContentType="${escapeXmlAttr(ct)}"/>`,
  )
  const seenOverrides = new Set<string>()
  const overrideLines: string[] = []
  for (const ov of opts.overrides) {
    const part = ov.partName.startsWith('/') ? ov.partName : `/${ov.partName}`
    if (seenOverrides.has(part)) continue
    seenOverrides.add(part)
    overrideLines.push(
      `  <Override PartName="${escapeXmlAttr(part)}" ContentType="${escapeXmlAttr(ov.contentType)}"/>`,
    )
  }

  return (
    `${XML_HEADER}<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">\n` +
    `${defaultLines.join('\n')}\n${overrideLines.join('\n')}\n</Types>\n`
  )
}

export function buildRootRelsXml(): string {
  return (
    `${XML_HEADER}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">\n` +
    `  <Relationship Id="rId1" Type="${REL_TYPES.officeDocument}" Target="word/document.xml"/>\n` +
    `  <Relationship Id="rId2" Type="${REL_TYPES.coreProperties}" Target="docProps/core.xml"/>\n` +
    `  <Relationship Id="rId3" Type="${REL_TYPES.extendedProperties}" Target="docProps/app.xml"/>\n` +
    `</Relationships>\n`
  )
}

export function buildDocumentRelsXml(rels: readonly DocumentRelEntry[]): string {
  const lines = rels.map((rel) => {
    const mode = rel.targetMode ? ` TargetMode="${escapeXmlAttr(rel.targetMode)}"` : ''
    return `  <Relationship Id="${escapeXmlAttr(rel.id)}" Type="${escapeXmlAttr(rel.type)}" Target="${escapeXmlAttr(rel.target)}"${mode}/>`
  })
  return (
    `${XML_HEADER}<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">\n` +
    `${lines.join('\n')}\n</Relationships>\n`
  )
}

function headingStyleXml(opts: {
  id: string
  name: string
  outlineLvl: number
  sizeHalfPt: number
  color: string
  before: number
  after: number
  ascii: string
  eastAsia: string
  bottomBorderColor?: string
}): string {
  const pBdr = opts.bottomBorderColor
    ? `<w:pBdr><w:bottom w:val="single" w:sz="6" w:space="4" w:color="${opts.bottomBorderColor}"/></w:pBdr>`
    : ''
  return (
    `  <w:style w:type="paragraph" w:styleId="${opts.id}">\n` +
    `    <w:name w:val="${opts.name}"/><w:basedOn w:val="Normal"/><w:next w:val="Normal"/><w:qFormat/>\n` +
    `    <w:pPr><w:keepNext/><w:keepLines/><w:widowControl/>${pBdr}<w:spacing w:before="${opts.before}" w:after="${opts.after}" w:line="280" w:lineRule="auto"/><w:outlineLvl w:val="${opts.outlineLvl}"/></w:pPr>\n` +
    `    <w:rPr>${rFontsXml(opts.ascii, opts.eastAsia)}<w:b/><w:bCs/><w:color w:val="${opts.color}"/><w:sz w:val="${opts.sizeHalfPt}"/><w:szCs w:val="${opts.sizeHalfPt}"/></w:rPr>\n` +
    `  </w:style>`
  )
}

export function buildStylesXml(preset: DocBuildPreset): string {
  const t = getPresetStyleTokens(preset)
  const h1Border = preset === 'corporate_blue' || preset === 'gov_formal' ? t.accentColor : undefined
  const h1 = headingStyleXml({
    id: 'Heading1', name: 'heading 1', outlineLvl: 0, sizeHalfPt: 34, color: t.headingColor,
    before: 320, after: 140, ascii: t.headingAscii, eastAsia: t.headingEastAsia, bottomBorderColor: h1Border,
  })
  const h2 = headingStyleXml({
    id: 'Heading2', name: 'heading 2', outlineLvl: 1, sizeHalfPt: 28, color: t.h2Color,
    before: 260, after: 100, ascii: t.headingAscii, eastAsia: t.headingEastAsia,
  })
  const h3 = headingStyleXml({
    id: 'Heading3', name: 'heading 3', outlineLvl: 2, sizeHalfPt: 24, color: t.headingColor,
    before: 200, after: 80, ascii: t.headingAscii, eastAsia: preset === 'gov_formal' ? t.quoteEastAsia : t.headingEastAsia,
  })
  const h4 = headingStyleXml({
    id: 'Heading4', name: 'heading 4', outlineLvl: 3, sizeHalfPt: 22, color: t.h2Color,
    before: 160, after: 60, ascii: t.headingAscii, eastAsia: t.headingEastAsia,
  })

  return (
    `${XML_HEADER}<w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">\n` +
    `  <w:docDefaults>\n` +
    `    <w:rPrDefault><w:rPr>${rFontsXml(t.bodyAscii, t.bodyEastAsia)}<w:color w:val="${t.textColor}"/><w:sz w:val="${t.bodySizeHalfPt}"/><w:szCs w:val="${t.bodySizeHalfPt}"/><w:lang w:val="en-US" w:eastAsia="zh-CN"/></w:rPr></w:rPrDefault>\n` +
    `    <w:pPrDefault><w:pPr><w:widowControl/><w:spacing w:after="${t.preset === 'gov_formal' ? 0 : 120}" w:line="${t.lineSpacingTwips}" w:lineRule="${t.lineRule}"/></w:pPr></w:pPrDefault>\n` +
    `  </w:docDefaults>\n` +
    `  <w:style w:type="paragraph" w:default="1" w:styleId="Normal"><w:name w:val="Normal"/><w:qFormat/><w:pPr><w:widowControl/></w:pPr></w:style>\n` +
    `${h1}\n${h2}\n${h3}\n${h4}\n` +
    `  <w:style w:type="paragraph" w:styleId="Title"><w:name w:val="Title"/><w:basedOn w:val="Normal"/><w:qFormat/><w:pPr><w:keepNext/><w:keepLines/><w:widowControl/><w:spacing w:before="240" w:after="160" w:line="280" w:lineRule="auto"/><w:jc w:val="center"/></w:pPr><w:rPr>${rFontsXml(t.headingAscii, t.headingEastAsia)}<w:b/><w:bCs/><w:color w:val="${t.headingColor}"/><w:sz w:val="48"/><w:szCs w:val="48"/></w:rPr></w:style>\n` +
    `  <w:style w:type="paragraph" w:styleId="Subtitle"><w:name w:val="Subtitle"/><w:basedOn w:val="Normal"/><w:pPr><w:keepLines/><w:widowControl/><w:spacing w:before="60" w:after="240" w:line="280" w:lineRule="auto"/><w:jc w:val="center"/></w:pPr><w:rPr>${rFontsXml(t.bodyAscii, t.bodyEastAsia)}<w:color w:val="${t.mutedColor}"/><w:sz w:val="28"/><w:szCs w:val="28"/></w:rPr></w:style>\n` +
    `  <w:style w:type="paragraph" w:styleId="Quote"><w:name w:val="Quote"/><w:basedOn w:val="Normal"/><w:pPr><w:keepLines/><w:widowControl/><w:pBdr><w:left w:val="single" w:sz="24" w:space="10" w:color="${t.quoteBorderColor}"/><w:between w:val="none" w:sz="0" w:space="0" w:color="auto"/></w:pBdr><w:shd w:val="clear" w:color="auto" w:fill="${t.quoteFill}"/><w:spacing w:before="100" w:after="100" w:line="280" w:lineRule="auto"/><w:ind w:left="360" w:right="200"/></w:pPr><w:rPr>${rFontsXml(t.bodyAscii, t.quoteEastAsia)}<w:color w:val="${t.mutedColor}"/></w:rPr></w:style>\n` +
    `  <w:style w:type="paragraph" w:styleId="CodeBlock"><w:name w:val="Code Block"/><w:basedOn w:val="Normal"/><w:pPr><w:keepLines/><w:widowControl/><w:pBdr><w:top w:val="single" w:sz="4" w:space="4" w:color="${t.codeBorderColor}"/><w:left w:val="single" w:sz="4" w:space="8" w:color="${t.codeBorderColor}"/><w:bottom w:val="single" w:sz="4" w:space="4" w:color="${t.codeBorderColor}"/><w:right w:val="single" w:sz="4" w:space="8" w:color="${t.codeBorderColor}"/><w:between w:val="none" w:sz="0" w:space="0" w:color="auto"/></w:pBdr><w:shd w:val="clear" w:color="auto" w:fill="${t.codeFill}"/><w:spacing w:before="0" w:after="0" w:line="240" w:lineRule="auto"/></w:pPr><w:rPr>${rFontsXml(t.codeAscii, t.codeEastAsia)}<w:color w:val="${t.textColor}"/><w:sz w:val="18"/><w:szCs w:val="18"/></w:rPr></w:style>\n` +
    `  <w:style w:type="paragraph" w:styleId="Caption"><w:name w:val="caption"/><w:basedOn w:val="Normal"/><w:pPr><w:keepLines/><w:widowControl/><w:spacing w:before="60" w:after="180" w:line="260" w:lineRule="auto"/><w:jc w:val="center"/></w:pPr><w:rPr>${rFontsXml(t.bodyAscii, t.bodyEastAsia)}<w:color w:val="${t.mutedColor}"/><w:sz w:val="18"/><w:szCs w:val="18"/></w:rPr></w:style>\n` +
    `  <w:style w:type="paragraph" w:styleId="TOCHeading"><w:name w:val="TOC Heading"/><w:basedOn w:val="Normal"/><w:pPr><w:keepNext/><w:keepLines/><w:widowControl/><w:spacing w:before="120" w:after="160" w:line="280" w:lineRule="auto"/></w:pPr><w:rPr>${rFontsXml(t.headingAscii, t.headingEastAsia)}<w:b/><w:bCs/><w:color w:val="${t.headingColor}"/><w:sz w:val="32"/><w:szCs w:val="32"/></w:rPr></w:style>\n` +
    `  <w:style w:type="paragraph" w:styleId="TOC1"><w:name w:val="toc 1"/><w:basedOn w:val="Normal"/><w:pPr><w:keepLines/><w:widowControl/><w:spacing w:after="60" w:line="280" w:lineRule="auto"/></w:pPr><w:rPr><w:b/><w:bCs/></w:rPr></w:style>\n` +
    `  <w:style w:type="paragraph" w:styleId="TOC2"><w:name w:val="toc 2"/><w:basedOn w:val="Normal"/><w:pPr><w:keepLines/><w:widowControl/><w:spacing w:after="40" w:line="280" w:lineRule="auto"/><w:ind w:left="320"/></w:pPr></w:style>\n` +
    `  <w:style w:type="paragraph" w:styleId="TOC3"><w:name w:val="toc 3"/><w:basedOn w:val="Normal"/><w:pPr><w:keepLines/><w:widowControl/><w:spacing w:after="40" w:line="280" w:lineRule="auto"/><w:ind w:left="640"/></w:pPr><w:rPr><w:color w:val="${t.mutedColor}"/></w:rPr></w:style>\n` +
    `  <w:style w:type="character" w:styleId="Hyperlink"><w:name w:val="Hyperlink"/><w:rPr><w:color w:val="${t.accentColor}"/><w:u w:val="single"/></w:rPr></w:style>\n` +
    `</w:styles>\n`
  )
}

export function buildNumberingXml(preset: DocBuildPreset, orderedListCount = 1): string {
  const t = getPresetStyleTokens(preset)
  const bulletLvls = ['\u2022', '\u25E6', '\u25AA']
    .map(
      (glyph, ilvl) =>
        `    <w:lvl w:ilvl="${ilvl}"><w:start w:val="1"/><w:numFmt w:val="bullet"/><w:lvlText w:val="${glyph}"/><w:lvlJc w:val="left"/><w:pPr><w:ind w:left="${420 * (ilvl + 1)}" w:hanging="240"/></w:pPr><w:rPr>${rFontsXml(t.bodyAscii, t.bodyEastAsia)}</w:rPr></w:lvl>`,
    )
    .join('\n')
  const decimalLvls = ['%1.', '%1.%2.', '%1.%2.%3.']
    .map(
      (fmt, ilvl) =>
        `    <w:lvl w:ilvl="${ilvl}"><w:start w:val="1"/><w:numFmt w:val="decimal"/><w:lvlText w:val="${fmt}"/><w:lvlJc w:val="left"/><w:pPr><w:ind w:left="${420 * (ilvl + 1)}" w:hanging="280"/></w:pPr><w:rPr>${rFontsXml(t.bodyAscii, t.bodyEastAsia)}</w:rPr></w:lvl>`,
    )
    .join('\n')

  return (
    `${XML_HEADER}<w:numbering xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">\n` +
    `  <w:abstractNum w:abstractNumId="0">\n${bulletLvls}\n  </w:abstractNum>\n` +
    `  <w:abstractNum w:abstractNumId="1">\n${decimalLvls}\n  </w:abstractNum>\n` +
    `  <w:num w:numId="1"><w:abstractNumId w:val="0"/></w:num>\n` +
    Array.from({ length: Math.max(1, orderedListCount) }, (_, idx) =>
      `  <w:num w:numId="${idx + 2}"><w:abstractNumId w:val="1"/><w:lvlOverride w:ilvl="0"><w:startOverride w:val="1"/></w:lvlOverride><w:lvlOverride w:ilvl="1"><w:startOverride w:val="1"/></w:lvlOverride><w:lvlOverride w:ilvl="2"><w:startOverride w:val="1"/></w:lvlOverride></w:num>`,
    ).join('\n') + '\n' +
    `</w:numbering>\n`
  )
}

export function buildSettingsXml(opts: { hasToc: boolean }): string {
  const updateFields = opts.hasToc ? '  <w:updateFields w:val="true"/>\n' : ''
  return (
    `${XML_HEADER}<w:settings xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">\n` +
    `${updateFields}  <w:defaultTabStop w:val="420"/>\n` +
    `  <w:characterSpacingControl w:val="compressPunctuation"/>\n  <w:compat/>\n</w:settings>\n`
  )
}

export function buildHeaderXml(preset: DocBuildPreset, headerText: string): string {
  const t = getPresetStyleTokens(preset)
  const borderXml =
    preset === 'gov_formal'
      ? ''
      : `<w:pBdr><w:bottom w:val="single" w:sz="4" w:space="4" w:color="${t.tableBorderColor}"/></w:pBdr>`
  return (
    `${XML_HEADER}<w:hdr xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">\n` +
    `  <w:p><w:pPr>${borderXml}<w:spacing w:after="0"/><w:jc w:val="right"/></w:pPr>` +
    `<w:r><w:rPr>${rFontsXml(t.bodyAscii, t.bodyEastAsia)}<w:color w:val="${t.mutedColor}"/><w:sz w:val="18"/><w:szCs w:val="18"/></w:rPr><w:t xml:space="preserve">${escapeXml(headerText)}</w:t></w:r></w:p>\n` +
    `</w:hdr>\n`
  )
}

function fieldRunXml(instr: string, placeholder: string, rPr: string): string {
  return (
    `<w:r>${rPr}<w:fldChar w:fldCharType="begin"/></w:r>` +
    `<w:r>${rPr}<w:instrText xml:space="preserve"> ${instr} </w:instrText></w:r>` +
    `<w:r>${rPr}<w:fldChar w:fldCharType="separate"/></w:r>` +
    `<w:r>${rPr}<w:t>${escapeXml(placeholder)}</w:t></w:r>` +
    `<w:r>${rPr}<w:fldChar w:fldCharType="end"/></w:r>`
  )
}

export function buildFooterXml(
  preset: DocBuildPreset,
  footerText: string | undefined,
  showPageNumbers: boolean,
): string {
  const t = getPresetStyleTokens(preset)
  const rPr = `<w:rPr>${rFontsXml(t.bodyAscii, t.bodyEastAsia)}<w:color w:val="${t.mutedColor}"/><w:sz w:val="18"/><w:szCs w:val="18"/></w:rPr>`
  const parts: string[] = []
  if (footerText) parts.push(`<w:r>${rPr}<w:t xml:space="preserve">${escapeXml(footerText)}</w:t></w:r>`)
  if (footerText && showPageNumbers) parts.push(`<w:r>${rPr}<w:t xml:space="preserve">   |   </w:t></w:r>`)
  if (showPageNumbers) {
    if (preset === 'gov_formal') {
      parts.push(`<w:r>${rPr}<w:t xml:space="preserve">— </w:t></w:r>`)
      parts.push(fieldRunXml('PAGE', '1', rPr))
      if (footerText) {
        parts.push(`<w:r>${rPr}<w:t xml:space="preserve"> / </w:t></w:r>`)
        parts.push(fieldRunXml('NUMPAGES', '1', rPr))
      }
      parts.push(`<w:r>${rPr}<w:t xml:space="preserve"> —</w:t></w:r>`)
    } else {
      parts.push(`<w:r>${rPr}<w:t xml:space="preserve">第 </w:t></w:r>`)
      parts.push(fieldRunXml('PAGE', '1', rPr))
      parts.push(`<w:r>${rPr}<w:t xml:space="preserve"> 页 / 共 </w:t></w:r>`)
      parts.push(fieldRunXml('NUMPAGES', '1', rPr))
      parts.push(`<w:r>${rPr}<w:t xml:space="preserve"> 页</w:t></w:r>`)
    }
  }
  const topRule =
    preset === 'gov_formal' && !footerText
      ? ''
      : `<w:pBdr><w:top w:val="single" w:sz="4" w:space="4" w:color="${t.tableBorderColor}"/></w:pBdr>`
  return (
    `${XML_HEADER}<w:ftr xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">\n` +
    `  <w:p><w:pPr>${topRule}<w:spacing w:before="40" w:after="0" w:line="240" w:lineRule="auto"/><w:jc w:val="center"/></w:pPr>${parts.join('')}</w:p>\n` +
    `</w:ftr>\n`
  )
}

export function buildCorePropsXml(opts: { title: string; author?: string; createdIso: string }): string {
  return (
    `${XML_HEADER}<cp:coreProperties xmlns:cp="http://schemas.openxmlformats.org/package/2006/metadata/core-properties" ` +
    `xmlns:dc="http://purl.org/dc/elements/1.1/" xmlns:dcterms="http://purl.org/dc/terms/" xmlns:xsi="http://www.w3.org/2001/XMLSchema-instance">\n` +
    `  <dc:title>${escapeXml(opts.title)}</dc:title>\n` +
    `  <dc:creator>${escapeXml(opts.author ?? 'AgentRouter Doc Build')}</dc:creator>\n` +
    `  <cp:lastModifiedBy>${escapeXml(opts.author ?? 'AgentRouter Doc Build')}</cp:lastModifiedBy>\n` +
    `  <dcterms:created xsi:type="dcterms:W3CDTF">${escapeXml(opts.createdIso)}</dcterms:created>\n` +
    `  <dcterms:modified xsi:type="dcterms:W3CDTF">${escapeXml(opts.createdIso)}</dcterms:modified>\n` +
    `</cp:coreProperties>\n`
  )
}

export function buildAppPropsXml(): string {
  return (
    `${XML_HEADER}<Properties xmlns="http://schemas.openxmlformats.org/officeDocument/2006/extended-properties">\n` +
    `  <Application>AgentRouter Zero-Python Doc Build</Application>\n  <AppVersion>1.0</AppVersion>\n</Properties>\n`
  )
}
