// Executive KPI / Summary Callout Cards & Preset-Styled Visual Section Dividers.
// Renders callouts strictly as OOXML merged bordered/shaded `<w:p>` blocks (ZERO `<w:tbl>`)
// with thick left accent rail, hairline top/right/bottom frame, calm preset-harmonized fills,
// `<w:keepNext/>` on header + non-final body lines, and `<w:keepLines/><w:widowControl/>`.
import { renderInlineRunsXml, textTagXml } from './ooxml-blocks.ts'
import { rFontsXml, type PresetStyleTokens } from './presets.ts'
import type { CalloutKind, DocBuildPreset, MarkdownCalloutBlock } from './types.ts'

export interface CalloutPaletteTokens {
  railColor: string
  borderColor: string
  fill: string
  titleColor: string
  bodyColor: string
  glyph: string
}

export const DEFAULT_CALLOUT_TITLES: Record<CalloutKind, string> = {
  summary: '执行摘要',
  note: '要点说明',
  important: '重要提示',
  tip: '实践建议',
  warning: '风险警示',
  caution: '严正注意',
}

const CALLOUT_PALETTES: Record<DocBuildPreset, Record<CalloutKind, CalloutPaletteTokens>> = {
  corporate_blue: {
    summary: {
      railColor: '1B365D',
      borderColor: 'B8CBE0',
      fill: 'EEF3F9',
      titleColor: '1B365D',
      bodyColor: '1F2937',
      glyph: '\u25A0',
    },
    note: {
      railColor: '2563EB',
      borderColor: 'BFDBFE',
      fill: 'EFF6FF',
      titleColor: '1D4ED8',
      bodyColor: '1F2937',
      glyph: '\u25AA',
    },
    important: {
      railColor: '3730A3',
      borderColor: 'C7D2FE',
      fill: 'EEF2FF',
      titleColor: '312E81',
      bodyColor: '1F2937',
      glyph: '\u25C6',
    },
    tip: {
      railColor: '0F766E',
      borderColor: '99F6E4',
      fill: 'F0FDFA',
      titleColor: '115E59',
      bodyColor: '1F2937',
      glyph: '\u25B8',
    },
    warning: {
      railColor: 'B45309',
      borderColor: 'FDE68A',
      fill: 'FFFBEB',
      titleColor: '92400E',
      bodyColor: '1F2937',
      glyph: '\u25B2',
    },
    caution: {
      railColor: 'B91C1C',
      borderColor: 'FECACA',
      fill: 'FEF2F2',
      titleColor: '991B1B',
      bodyColor: '1F2937',
      glyph: '\u25B2',
    },
  },
  gov_formal: {
    summary: {
      railColor: '111827',
      borderColor: '9CA3AF',
      fill: 'F3F4F6',
      titleColor: '111827',
      bodyColor: '111827',
      glyph: '\u25A0',
    },
    note: {
      railColor: '4B5563',
      borderColor: 'D1D5DB',
      fill: 'F9FAFB',
      titleColor: '374151',
      bodyColor: '111827',
      glyph: '\u25AA',
    },
    important: {
      railColor: 'C00000',
      borderColor: 'E5B4B4',
      fill: 'FDF2F2',
      titleColor: '7F1D1D',
      bodyColor: '111827',
      glyph: '\u25C6',
    },
    tip: {
      railColor: '166534',
      borderColor: 'BBDEC6',
      fill: 'F3FAF5',
      titleColor: '14532D',
      bodyColor: '111827',
      glyph: '\u25B8',
    },
    warning: {
      railColor: '92400E',
      borderColor: 'E5D399',
      fill: 'FEFCE8',
      titleColor: '78350F',
      bodyColor: '111827',
      glyph: '\u25B2',
    },
    caution: {
      railColor: 'C00000',
      borderColor: 'DC2626',
      fill: 'FEF2F2',
      titleColor: '7F1D1D',
      bodyColor: '111827',
      glyph: '\u25B2',
    },
  },
  clean_modern: {
    summary: {
      railColor: '0F172A',
      borderColor: 'CBD5E1',
      fill: 'EDF2F7',
      titleColor: '0F172A',
      bodyColor: '1E293B',
      glyph: '\u25A0',
    },
    note: {
      railColor: '0284C7',
      borderColor: 'BAE6FD',
      fill: 'F0F9FF',
      titleColor: '0369A1',
      bodyColor: '1E293B',
      glyph: '\u25AA',
    },
    important: {
      railColor: '4F46E5',
      borderColor: 'DDD6FE',
      fill: 'F5F3FF',
      titleColor: '4338CA',
      bodyColor: '1E293B',
      glyph: '\u25C6',
    },
    tip: {
      railColor: '059669',
      borderColor: 'A7F3D0',
      fill: 'ECFDF5',
      titleColor: '047857',
      bodyColor: '1E293B',
      glyph: '\u25B8',
    },
    warning: {
      railColor: 'D97706',
      borderColor: 'FDE68A',
      fill: 'FFFBEB',
      titleColor: 'B45309',
      bodyColor: '1E293B',
      glyph: '\u25B2',
    },
    caution: {
      railColor: 'DC2626',
      borderColor: 'FECDD3',
      fill: 'FFF1F2',
      titleColor: 'BE123C',
      bodyColor: '1E293B',
      glyph: '\u25B2',
    },
  },
}

export function getCalloutPalette(
  preset: DocBuildPreset,
  kind: CalloutKind,
): CalloutPaletteTokens {
  return CALLOUT_PALETTES[preset][kind]
}

function buildCalloutBorderAndShadeXml(palette: CalloutPaletteTokens): string {
  // Identical pBdr + shd + ind across every callout paragraph causes Word/WPS/LibreOffice
  // to merge all lines into ONE seamless shaded framed executive card without using <w:tbl>.
  return (
    `<w:pBdr>` +
    `<w:top w:val="single" w:sz="4" w:space="6" w:color="${palette.borderColor}"/>` +
    `<w:left w:val="single" w:sz="24" w:space="12" w:color="${palette.railColor}"/>` +
    `<w:bottom w:val="single" w:sz="4" w:space="6" w:color="${palette.borderColor}"/>` +
    `<w:right w:val="single" w:sz="4" w:space="10" w:color="${palette.borderColor}"/>` +
    `<w:between w:val="none" w:sz="0" w:space="0" w:color="auto"/>` +
    `</w:pBdr>` +
    `<w:shd w:val="clear" w:color="auto" w:fill="${palette.fill}"/>`
  )
}

export function renderCalloutXml(
  block: MarkdownCalloutBlock,
  tokens: PresetStyleTokens,
  registerHyperlink: (url: string) => string,
): string[] {
  const palette = getCalloutPalette(tokens.preset, block.calloutType)
  const frameXml = buildCalloutBorderAndShadeXml(palette)
  const hasBody = block.paragraphs.length > 0
  const bodySize = tokens.preset === 'gov_formal' ? 24 : tokens.bodySizeHalfPt
  const headerSize = tokens.preset === 'gov_formal' ? 26 : tokens.bodySizeHalfPt + 1
  const keepCompactBody = block.paragraphs.length <= 3
  const out: string[] = []

  const headerKeepNext = hasBody ? '<w:keepNext/>' : ''
  const headerAfter = hasBody ? '60' : '140'
  const badgeFont = rFontsXml(tokens.headingAscii, tokens.headingEastAsia)

  let headerRunsXml: string
  if (tokens.preset === 'gov_formal') {
    const titleInner = block.titleRuns
      ? renderInlineRunsXml(block.titleRuns, tokens, registerHyperlink, {
          bold: true,
          color: palette.titleColor,
          sizeHalfPt: headerSize,
          fontAscii: tokens.headingAscii,
          fontEastAsia: tokens.headingEastAsia,
        })
      : `<w:r><w:rPr>${badgeFont}<w:b/><w:bCs/><w:color w:val="${palette.titleColor}"/><w:sz w:val="${headerSize}"/><w:szCs w:val="${headerSize}"/></w:rPr>${textTagXml(DEFAULT_CALLOUT_TITLES[block.calloutType])}</w:r>`
    const bracketRPr = `<w:rPr>${badgeFont}<w:b/><w:bCs/><w:color w:val="${palette.railColor}"/><w:sz w:val="${headerSize}"/><w:szCs w:val="${headerSize}"/></w:rPr>`
    headerRunsXml = `<w:r>${bracketRPr}${textTagXml('【')}</w:r>${titleInner}<w:r>${bracketRPr}${textTagXml('】')}</w:r>`
  } else {
    const badgeRun =
      `<w:r><w:rPr>${badgeFont}<w:b/><w:bCs/><w:color w:val="${palette.railColor}"/><w:sz w:val="${headerSize}"/><w:szCs w:val="${headerSize}"/></w:rPr>` +
      `${textTagXml(`${palette.glyph} `)}</w:r>`
    const titleRuns = block.titleRuns
      ? renderInlineRunsXml(block.titleRuns, tokens, registerHyperlink, {
          bold: true,
          color: palette.titleColor,
          sizeHalfPt: headerSize,
          fontAscii: tokens.headingAscii,
          fontEastAsia: tokens.headingEastAsia,
        })
      : `<w:r><w:rPr>${badgeFont}<w:b/><w:bCs/><w:color w:val="${palette.titleColor}"/><w:sz w:val="${headerSize}"/><w:szCs w:val="${headerSize}"/></w:rPr>${textTagXml(DEFAULT_CALLOUT_TITLES[block.calloutType])}</w:r>`
    headerRunsXml = `${badgeRun}${titleRuns}`
  }

  out.push(
    `<w:p><w:pPr>${headerKeepNext}<w:keepLines/><w:widowControl/>${frameXml}` +
      `<w:spacing w:before="140" w:after="${headerAfter}" w:line="${tokens.preset === 'gov_formal' ? 320 : tokens.lineSpacingTwips}" w:lineRule="auto"/>` +
      `<w:ind w:left="160" w:right="160"/></w:pPr>${headerRunsXml}</w:p>`,
  )

  for (let idx = 0; idx < block.paragraphs.length; idx += 1) {
    const isLast = idx === block.paragraphs.length - 1
    const keepNext = !isLast && keepCompactBody ? '<w:keepNext/>' : ''
    const after = isLast ? '140' : '60'
    const runsXml = renderInlineRunsXml(block.paragraphs[idx]!, tokens, registerHyperlink, {
      color: palette.bodyColor,
      sizeHalfPt: bodySize,
      fontAscii: tokens.bodyAscii,
      fontEastAsia: tokens.quoteEastAsia,
    })
    out.push(
      `<w:p><w:pPr>${keepNext}<w:keepLines/><w:widowControl/>${frameXml}` +
        `<w:spacing w:before="0" w:after="${after}" w:line="${tokens.preset === 'gov_formal' ? 320 : tokens.lineSpacingTwips}" w:lineRule="auto"/>` +
        `<w:ind w:left="160" w:right="160"/></w:pPr>${runsXml}</w:p>`,
    )
  }

  return out
}

export function renderDividerXml(tokens: PresetStyleTokens): string {
  if (tokens.preset === 'gov_formal') {
    return (
      `<w:p><w:pPr><w:keepLines/><w:widowControl/>` +
      `<w:pBdr><w:bottom w:val="double" w:sz="6" w:space="1" w:color="${tokens.dividerColor}"/></w:pBdr>` +
      `<w:spacing w:before="160" w:after="180" w:line="120" w:lineRule="exact"/>` +
      `<w:rPr><w:sz w:val="4"/><w:szCs w:val="4"/></w:rPr></w:pPr></w:p>`
    )
  }
  if (tokens.preset === 'clean_modern') {
    return (
      `<w:p><w:pPr><w:keepLines/><w:widowControl/>` +
      `<w:pBdr><w:bottom w:val="single" w:sz="4" w:space="1" w:color="${tokens.dividerColor}"/></w:pBdr>` +
      `<w:spacing w:before="180" w:after="180" w:line="120" w:lineRule="exact"/>` +
      `<w:ind w:left="720" w:right="720"/>` +
      `<w:rPr><w:sz w:val="4"/><w:szCs w:val="4"/></w:rPr></w:pPr></w:p>`
    )
  }
  // corporate_blue
  return (
    `<w:p><w:pPr><w:keepLines/><w:widowControl/>` +
    `<w:pBdr><w:bottom w:val="single" w:sz="8" w:space="1" w:color="${tokens.dividerColor}"/></w:pBdr>` +
    `<w:spacing w:before="160" w:after="180" w:line="120" w:lineRule="exact"/>` +
    `<w:rPr><w:sz w:val="4"/><w:szCs w:val="4"/></w:rPr></w:pPr></w:p>`
  )
}
