// CJK-first Enterprise Typography Presets & OOXML XML Escape/Font Primitives.
// Defines 3 executive `.docx` presets:
//   - `corporate_blue`: Microsoft YaHei / Calibri, navy #1B365D headings, zebra #F4F7FB tables
//   - `gov_formal`: 仿宋 / 黑体 / 楷体 (GB/T 9704 official Chinese document aesthetic)
//   - `clean_modern`: PingFang SC / Microsoft YaHei / Inter, slate #0F172A, minimalist hairlines
import type { DocBuildPreset, PageLayoutConfig } from './types.ts'

export const XML_HEADER = '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>\n'

export const REL_TYPES = {
  officeDocument: 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument',
  coreProperties: 'http://schemas.openxmlformats.org/package/2006/relationships/metadata/core-properties',
  extendedProperties:
    'http://schemas.openxmlformats.org/officeDocument/2006/relationships/extended-properties',
  styles: 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles',
  numbering: 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/numbering',
  settings: 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/settings',
  header: 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/header',
  footer: 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/footer',
  hyperlink: 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/hyperlink',
  image: 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/image',
  theme: 'http://schemas.openxmlformats.org/officeDocument/2006/relationships/theme',
} as const

export interface PresetStyleTokens {
  preset: DocBuildPreset
  bodyAscii: string
  bodyEastAsia: string
  headingAscii: string
  headingEastAsia: string
  quoteEastAsia: string
  codeAscii: string
  codeEastAsia: string
  bodySizeHalfPt: number
  lineSpacingTwips: number
  lineRule: 'auto' | 'exact'
  headingColor: string
  h2Color: string
  accentColor: string
  textColor: string
  mutedColor: string
  tableHeaderFill: string
  tableHeaderText: string
  tableHeaderBottomBorder: string
  tableZebraFill: string
  tableBorderColor: string
  quoteFill: string
  quoteBorderColor: string
  codeFill: string
  codeBorderColor: string
  coverBandFill: string
  coverBandText: string
  coverRuleColor: string
  coverCardFill: string
  coverCardBorder: string
  coverCardAccentBorder: string
  coverCardDivider: string
  dividerColor: string
  defaultPageLayout: PageLayoutConfig
}

const PRESET_TOKENS: Record<DocBuildPreset, PresetStyleTokens> = {
  corporate_blue: {
    preset: 'corporate_blue',
    bodyAscii: 'Calibri',
    bodyEastAsia: 'Microsoft YaHei',
    headingAscii: 'Calibri',
    headingEastAsia: 'Microsoft YaHei',
    quoteEastAsia: 'Microsoft YaHei',
    codeAscii: 'Consolas',
    codeEastAsia: 'Microsoft YaHei',
    bodySizeHalfPt: 21, // 10.5pt
    lineSpacingTwips: 276, // 1.15x
    lineRule: 'auto',
    headingColor: '1B365D',
    h2Color: '1E3A8A',
    accentColor: '2563EB',
    textColor: '1F2937',
    mutedColor: '64748B',
    tableHeaderFill: '1B365D',
    tableHeaderText: 'FFFFFF',
    tableHeaderBottomBorder: '1B365D',
    tableZebraFill: 'F4F7FB',
    tableBorderColor: 'CBD5E1',
    quoteFill: 'EFF6FF',
    quoteBorderColor: '2563EB',
    codeFill: 'F8FAFC',
    codeBorderColor: 'CBD5E1',
    coverBandFill: '1B365D',
    coverBandText: 'F8FAFC',
    coverRuleColor: '2563EB',
    coverCardFill: 'F4F7FB',
    coverCardBorder: 'CBD5E1',
    coverCardAccentBorder: '1B365D',
    coverCardDivider: 'DCE4EF',
    dividerColor: '94A3B8',
    defaultPageLayout: {
      widthTwips: 11906,
      heightTwips: 16838,
      topTwips: 1440,
      bottomTwips: 1440,
      leftTwips: 1440,
      rightTwips: 1440,
      headerTwips: 720,
      footerTwips: 720,
    },
  },
  gov_formal: {
    preset: 'gov_formal',
    bodyAscii: 'Times New Roman',
    bodyEastAsia: '仿宋',
    headingAscii: 'Times New Roman',
    headingEastAsia: '黑体',
    quoteEastAsia: '楷体',
    codeAscii: 'Consolas',
    codeEastAsia: '仿宋',
    bodySizeHalfPt: 32, // 三号 16pt (GB/T 9704 仿宋正文)
    lineSpacingTwips: 560, // 28pt fixed line spacing (GB/T 9704)
    lineRule: 'exact',
    headingColor: '111827',
    h2Color: '111827',
    accentColor: '374151',
    textColor: '111827',
    mutedColor: '4B5563',
    tableHeaderFill: 'F3F4F6',
    tableHeaderText: '111827',
    tableHeaderBottomBorder: '111827',
    tableZebraFill: 'F9FAFB',
    tableBorderColor: '6B7280',
    quoteFill: 'F9FAFB',
    quoteBorderColor: '374151',
    codeFill: 'F9FAFB',
    codeBorderColor: '9CA3AF',
    coverBandFill: 'FFFFFF',
    coverBandText: 'C00000',
    coverRuleColor: 'C00000',
    coverCardFill: 'F9FAFB',
    coverCardBorder: '9CA3AF',
    coverCardAccentBorder: '374151',
    coverCardDivider: 'D1D5DB',
    dividerColor: '6B7280',
    defaultPageLayout: {
      widthTwips: 11906,
      heightTwips: 16838,
      topTwips: 2098, // 37mm (GB/T 9704)
      bottomTwips: 1984, // 35mm
      leftTwips: 1587, // 28mm
      rightTwips: 1474, // 26mm
      headerTwips: 850,
      footerTwips: 850,
    },
  },
  clean_modern: {
    preset: 'clean_modern',
    bodyAscii: 'Inter',
    bodyEastAsia: 'PingFang SC',
    headingAscii: 'Inter',
    headingEastAsia: 'PingFang SC',
    quoteEastAsia: 'PingFang SC',
    codeAscii: 'JetBrains Mono',
    codeEastAsia: 'Microsoft YaHei',
    bodySizeHalfPt: 21,
    lineSpacingTwips: 300,
    lineRule: 'auto',
    headingColor: '0F172A',
    h2Color: '1E293B',
    accentColor: '0284C7',
    textColor: '1E293B',
    mutedColor: '64748B',
    tableHeaderFill: 'F1F5F9',
    tableHeaderText: '0F172A',
    tableHeaderBottomBorder: '0F172A',
    tableZebraFill: 'F8FAFC',
    tableBorderColor: 'E2E8F0',
    quoteFill: 'F8FAFC',
    quoteBorderColor: '0F172A',
    codeFill: 'F1F5F9',
    codeBorderColor: 'E2E8F0',
    coverBandFill: 'F1F5F9',
    coverBandText: '334155',
    coverRuleColor: '0284C7',
    coverCardFill: 'F8FAFC',
    coverCardBorder: 'E2E8F0',
    coverCardAccentBorder: '0F172A',
    coverCardDivider: 'E2E8F0',
    dividerColor: 'CBD5E1',
    defaultPageLayout: {
      widthTwips: 11906,
      heightTwips: 16838,
      topTwips: 1440,
      bottomTwips: 1440,
      leftTwips: 1440,
      rightTwips: 1440,
      headerTwips: 720,
      footerTwips: 720,
    },
  },
}

export function getPresetStyleTokens(preset: DocBuildPreset): PresetStyleTokens {
  return PRESET_TOKENS[preset]
}

// Strip XML 1.0 illegal control characters (preserve \t, \n, \r) and unpaired UTF-16 surrogates.
const XML10_ILLEGAL_CTRL_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/g
const LONE_SURROGATE_RE = /(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]|[\uD800-\uDBFF](?![\uDC00-\uDFFF])/g

export function stripXmlControlChars(raw: string): string {
  return raw.replace(XML10_ILLEGAL_CTRL_RE, '').replace(LONE_SURROGATE_RE, '')
}

export function escapeXml(raw: string): string {
  return stripXmlControlChars(raw).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;')
}

export function escapeXmlAttr(raw: string): string {
  return escapeXml(raw).replace(/"/g, '&quot;').replace(/\r/g, '&#13;').replace(/\n/g, '&#10;')
}

export function rFontsXml(ascii: string, eastAsia: string): string {
  const a = escapeXmlAttr(ascii)
  const ea = escapeXmlAttr(eastAsia)
  return `<w:rFonts w:ascii="${a}" w:hAnsi="${a}" w:eastAsia="${ea}" w:cs="${a}"/>`
}
