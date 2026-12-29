// Boardroom Cover Page OOXML Renderer for Enterprise `.docx` Output.
// Renders preset-distinct executive accent header bands, crisp document-number/version cues,
// refined Title/Subtitle hierarchy, and a tab-stop-aligned bordered/shaded 2-column metadata
// card block (`<w:tabs>` + `<w:pBdr>` + `<w:between>` + `<w:shd>`) using ZERO `<w:tbl>` so
// `container_office_extract` keeps `extracted.tables` 100% pure for real data tables.
import { renderPageBreakXml, textTagXml } from './ooxml-blocks.ts'
import { rFontsXml, type PresetStyleTokens } from './presets.ts'
import type { DocBuildCover } from './types.ts'

function renderExecutiveHeaderBandXml(
  cover: DocBuildCover,
  tokens: PresetStyleTokens,
  contentWidthTwips: number,
): string {
  const fontXml = rFontsXml(tokens.headingAscii, tokens.headingEastAsia)
  const leftCue = cover.documentNo ?? ''
  const rightCue = cover.version ? `版本 ${cover.version}` : ''
  const rightTab = `<w:tabs><w:tab w:val="right" w:pos="${contentWidthTwips}"/></w:tabs>`

  if (tokens.preset === 'gov_formal') {
    const cueRPr = `<w:rPr>${fontXml}<w:color w:val="${tokens.coverBandText}"/><w:sz w:val="20"/><w:szCs w:val="20"/></w:rPr>`
    const runs: string[] = []
    if (leftCue) runs.push(`<w:r>${cueRPr}${textTagXml(leftCue)}</w:r>`)
    if (rightCue) {
      runs.push(`<w:r>${cueRPr}<w:tab/></w:r>`)
      runs.push(`<w:r>${cueRPr}${textTagXml(rightCue)}</w:r>`)
    }
    return (
      `<w:p><w:pPr><w:keepLines/><w:widowControl/>` +
      `<w:pBdr><w:bottom w:val="double" w:sz="18" w:space="8" w:color="${tokens.coverRuleColor}"/></w:pBdr>` +
      `${rightTab}<w:spacing w:before="120" w:after="1300"/></w:pPr>${runs.join('')}</w:p>`
    )
  }

  if (tokens.preset === 'clean_modern') {
    const cueRPr = `<w:rPr>${fontXml}<w:b/><w:bCs/><w:color w:val="${tokens.coverBandText}"/><w:spacing w:val="12"/><w:sz w:val="18"/><w:szCs w:val="18"/></w:rPr>`
    const verRPr = `<w:rPr>${fontXml}<w:color w:val="${tokens.accentColor}"/><w:sz w:val="18"/><w:szCs w:val="18"/></w:rPr>`
    const runs: string[] = []
    if (leftCue) runs.push(`<w:r>${cueRPr}${textTagXml(leftCue)}</w:r>`)
    if (rightCue) {
      runs.push(`<w:r>${verRPr}<w:tab/></w:r>`)
      runs.push(`<w:r>${verRPr}${textTagXml(rightCue)}</w:r>`)
    }
    return (
      `<w:p><w:pPr><w:keepLines/><w:widowControl/>` +
      `<w:pBdr>` +
      `<w:top w:val="single" w:sz="16" w:space="8" w:color="${tokens.headingColor}"/>` +
      `<w:bottom w:val="single" w:sz="6" w:space="8" w:color="${tokens.coverRuleColor}"/>` +
      `</w:pBdr>` +
      `<w:shd w:val="clear" w:color="auto" w:fill="${tokens.coverBandFill}"/>` +
      `${rightTab}<w:spacing w:before="0" w:after="1200"/></w:pPr>${runs.join('')}</w:p>`
    )
  }

  // corporate_blue: deep navy executive header band with crisp royal-blue bottom bar
  const cueRPr = `<w:rPr>${fontXml}<w:b/><w:bCs/><w:color w:val="${tokens.coverBandText}"/><w:spacing w:val="10"/><w:sz w:val="19"/><w:szCs w:val="19"/></w:rPr>`
  const verRPr = `<w:rPr>${fontXml}<w:color w:val="DBEAFE"/><w:sz w:val="19"/><w:szCs w:val="19"/></w:rPr>`
  const runs: string[] = []
  if (leftCue) {
    runs.push(`<w:r>${cueRPr}${textTagXml(leftCue)}</w:r>`)
  }
  if (rightCue) {
    runs.push(`<w:r>${verRPr}<w:tab/></w:r>`)
    runs.push(`<w:r>${verRPr}${textTagXml(rightCue)}</w:r>`)
  }
  return (
    `<w:p><w:pPr><w:keepLines/><w:widowControl/>` +
    `<w:pBdr>` +
    `<w:top w:val="single" w:sz="12" w:space="10" w:color="${tokens.coverBandFill}"/>` +
    `<w:left w:val="single" w:sz="12" w:space="12" w:color="${tokens.coverBandFill}"/>` +
    `<w:bottom w:val="single" w:sz="18" w:space="10" w:color="${tokens.coverRuleColor}"/>` +
    `<w:right w:val="single" w:sz="12" w:space="12" w:color="${tokens.coverBandFill}"/>` +
    `</w:pBdr>` +
    `<w:shd w:val="clear" w:color="auto" w:fill="${tokens.coverBandFill}"/>` +
    `${rightTab}<w:spacing w:before="0" w:after="1200"/></w:pPr>${runs.join('')}</w:p>`
  )
}

function renderMetadataCardXml(
  metaRows: ReadonlyArray<[string, string]>,
  tokens: PresetStyleTokens,
  contentWidthTwips: number,
): string[] {
  if (metaRows.length === 0) return []

  const isGov = tokens.preset === 'gov_formal'
  const isModern = tokens.preset === 'clean_modern'
  const indentLeft = isGov ? 600 : 120
  const indentRight = isGov ? 600 : 120
  const valueTabPos = Math.min(Math.floor(contentWidthTwips * 0.42), indentLeft + 1880)

  const topSz = isGov ? '10' : isModern ? '8' : '12'
  const leftSz = isGov ? '6' : isModern ? '12' : '18'
  const leftColor = isModern ? tokens.accentColor : tokens.coverCardAccentBorder
  const fontSize = isGov ? '22' : '21'
  const labelFont = rFontsXml(tokens.headingAscii, tokens.headingEastAsia)
  const valueFont = rFontsXml(tokens.bodyAscii, tokens.bodyEastAsia)
  const labelColor = isGov ? tokens.mutedColor : tokens.headingColor

  // Identical pBdr (with w:between), shd, tabs, and ind across all rows merges them into
  // a crisp 2-column executive metadata card with horizontal hairline dividers (zero <w:tbl>).
  const cardBorderAndShade =
    `<w:pBdr>` +
    `<w:top w:val="single" w:sz="${topSz}" w:space="8" w:color="${tokens.coverCardAccentBorder}"/>` +
    `<w:left w:val="single" w:sz="${leftSz}" w:space="14" w:color="${leftColor}"/>` +
    `<w:bottom w:val="single" w:sz="6" w:space="8" w:color="${tokens.coverCardBorder}"/>` +
    `<w:right w:val="single" w:sz="6" w:space="14" w:color="${tokens.coverCardBorder}"/>` +
    `<w:between w:val="single" w:sz="4" w:space="6" w:color="${tokens.coverCardDivider}"/>` +
    `</w:pBdr>` +
    `<w:shd w:val="clear" w:color="auto" w:fill="${tokens.coverCardFill}"/>` +
    `<w:tabs><w:tab w:val="left" w:pos="${valueTabPos}"/></w:tabs>`

  const out: string[] = []
  for (let idx = 0; idx < metaRows.length; idx += 1) {
    const [label, value] = metaRows[idx]!
    const isFirst = idx === 0
    const isLast = idx === metaRows.length - 1
    const keepNext = isLast ? '' : '<w:keepNext/>'
    const before = isFirst ? '110' : '70'
    const after = isLast ? '110' : '70'

    out.push(
      `<w:p><w:pPr>${keepNext}<w:keepLines/><w:widowControl/>${cardBorderAndShade}` +
        `<w:spacing w:before="${before}" w:after="${after}" w:line="280" w:lineRule="auto"/>` +
        `<w:ind w:left="${indentLeft}" w:right="${indentRight}"/></w:pPr>` +
        `<w:r><w:rPr>${labelFont}<w:b/><w:bCs/><w:color w:val="${labelColor}"/><w:sz w:val="${fontSize}"/><w:szCs w:val="${fontSize}"/></w:rPr>${textTagXml(label)}</w:r>` +
        `<w:r><w:tab/></w:r>` +
        `<w:r><w:rPr>${valueFont}<w:color w:val="${tokens.textColor}"/><w:sz w:val="${fontSize}"/><w:szCs w:val="${fontSize}"/></w:rPr>${textTagXml(value)}</w:r></w:p>`,
    )
  }

  return out
}

export function renderCoverPageXml(
  cover: DocBuildCover,
  tokens: PresetStyleTokens,
  contentWidthTwips = 9026,
): string[] {
  const parts: string[] = [renderExecutiveHeaderBandXml(cover, tokens, contentWidthTwips)]
  const titleJc = tokens.preset === 'gov_formal' ? 'center' : 'left'
  const titleKeepNext = cover.subtitle ? '<w:keepNext/>' : ''

  parts.push(
    `<w:p><w:pPr><w:pStyle w:val="Title"/>${titleKeepNext}<w:keepLines/><w:widowControl/><w:jc w:val="${titleJc}"/></w:pPr>` +
      `<w:r>${textTagXml(cover.title ?? '未命名文档')}</w:r></w:p>`,
  )

  if (cover.subtitle) {
    parts.push(
      `<w:p><w:pPr><w:pStyle w:val="Subtitle"/><w:keepLines/><w:widowControl/><w:jc w:val="${titleJc}"/></w:pPr>` +
        `<w:r>${textTagXml(cover.subtitle)}</w:r></w:p>`,
    )
  }

  // Editorial accent rule anchoring the title block before metadata section
  if (tokens.preset === 'gov_formal') {
    parts.push(
      `<w:p><w:pPr><w:keepLines/><w:widowControl/>` +
        `<w:pBdr><w:bottom w:val="single" w:sz="6" w:space="2" w:color="${tokens.coverCardBorder}"/></w:pBdr>` +
        `<w:spacing w:before="200" w:after="1400" w:line="120" w:lineRule="exact"/>` +
        `<w:ind w:left="1400" w:right="1400"/>` +
        `<w:rPr><w:sz w:val="4"/><w:szCs w:val="4"/></w:rPr></w:pPr></w:p>`,
    )
  } else {
    const shortRuleRight = Math.max(2400, Math.floor(contentWidthTwips * 0.62))
    const ruleSz = tokens.preset === 'corporate_blue' ? '18' : '12'
    parts.push(
      `<w:p><w:pPr><w:keepLines/><w:widowControl/>` +
        `<w:pBdr><w:bottom w:val="single" w:sz="${ruleSz}" w:space="2" w:color="${tokens.coverRuleColor}"/></w:pBdr>` +
        `<w:spacing w:before="140" w:after="1400" w:line="120" w:lineRule="exact"/>` +
        `<w:ind w:right="${shortRuleRight}"/>` +
        `<w:rPr><w:sz w:val="4"/><w:szCs w:val="4"/></w:rPr></w:pPr></w:p>`,
    )
  }

  const metaRows: Array<[string, string]> = []
  if (cover.organization) metaRows.push(['编制单位', cover.organization])
  if (cover.author) metaRows.push(['编制作者', cover.author])
  if (cover.version) metaRows.push(['文档版本', cover.version])
  if (cover.date) metaRows.push(['编制日期', cover.date])

  parts.push(...renderMetadataCardXml(metaRows, tokens, contentWidthTwips))
  parts.push(renderPageBreakXml())
  return parts
}
