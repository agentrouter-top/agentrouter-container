// Multi-sheet OOXML (`.xlsx`) workbook builder with XML 1.0 control-char & surrogate sanitization.
import { escapeXml, indexToColLetters, stripXmlControlChars } from './xml-utils.js'
import { TEXT_ENCODER, zipEntries } from './zip-codec.js'

export function sanitizeExcelSheetName(rawName, usedNames = new Set()) {
  let cleaned = stripXmlControlChars(rawName ?? '')
    .replace(/[:\\/?*\[\]]/g, ' ')
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/^'+|'+$/g, '')
  if (!cleaned) cleaned = 'Sheet'
  const base = cleaned.slice(0, 31)
  if (!usedNames.has(base.toLowerCase())) {
    usedNames.add(base.toLowerCase())
    return base
  }
  for (let n = 2; n < 1000; n++) {
    const suffix = `_${n}`
    const candidate = `${base.slice(0, 31 - suffix.length)}${suffix}`
    if (!usedNames.has(candidate.toLowerCase())) {
      usedNames.add(candidate.toLowerCase())
      return candidate
    }
  }
  const fallback = `Sheet_${Date.now().toString().slice(-6)}`.slice(0, 31)
  usedNames.add(fallback.toLowerCase())
  return fallback
}

function estimateDisplayWidth(text) {
  const str = String(text ?? '')
  let w = 0
  for (let i = 0; i < str.length; i++) {
    w += str.charCodeAt(i) > 0xff ? 2 : 1
  }
  return w
}

function buildStylesXml() {
  return [
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>',
    '<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">',
    '<numFmts count="1">',
    '<numFmt numFmtId="164" formatCode="#,##0.00;-#,##0.00;&quot;0.00&quot;"/>',
    '</numFmts>',
    '<fonts count="3">',
    '<font><sz val="10"/><name val="Calibri"/></font>',
    '<font><b/><sz val="10"/><color rgb="FF0F172A"/><name val="Calibri"/></font>',
    '<font><b/><sz val="11"/><color rgb="FF0F766E"/><name val="Calibri"/></font>',
    '</fonts>',
    '<fills count="3">',
    '<fill><patternFill patternType="none"/></fill>',
    '<fill><patternFill patternType="gray125"/></fill>',
    '<fill><patternFill patternType="solid"><fgColor rgb="FFF1F5F9"/></patternFill></fill>',
    '</fills>',
    '<borders count="2">',
    '<border><left/><right/><top/><bottom/><diagonal/></border>',
    '<border><left/><right/><top/><bottom style="thin"><color rgb="FFCBD5E1"/></bottom><diagonal/></border>',
    '</borders>',
    '<cellStyleXfs count="1">',
    '<xf numFmtId="0" fontId="0" fillId="0" borderId="0"/>',
    '</cellStyleXfs>',
    '<cellXfs count="4">',
    '<xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>',
    '<xf numFmtId="0" fontId="1" fillId="2" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1"/>',
    '<xf numFmtId="164" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>',
    '<xf numFmtId="3" fontId="0" fillId="0" borderId="0" xfId="0" applyNumberFormat="1"/>',
    '</cellXfs>',
    '<cellStyles count="1"><cellStyle name="Normal" xfId="0" builtinId="0"/></cellStyles>',
    '</styleSheet>',
  ].join('')
}

function buildSharedStringsXml(strings) {
  const items = strings
    .map((text) => {
      const safe = stripXmlControlChars(text)
      const needsPreserve = /^\s|\s$|\n/.test(safe)
      const spaceAttr = needsPreserve ? ' xml:space="preserve"' : ''
      return `<si><t${spaceAttr}>${escapeXml(safe)}</t></si>`
    })
    .join('')
  return (
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    `<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="${strings.length}" uniqueCount="${strings.length}">` +
    items +
    '</sst>'
  )
}

function normalizeXlsxCellSpec(cell, isHeaderRow) {
  if (cell !== null && typeof cell === 'object' && !Array.isArray(cell) && 'value' in cell) {
    return {
      value: cell.value,
      type: cell.type ?? (isHeaderRow ? 'header' : typeof cell.value === 'number' ? 'number' : 'string'),
    }
  }
  return {
    value: cell,
    type: isHeaderRow ? 'header' : typeof cell === 'number' ? 'number' : 'string',
  }
}

/**
 * Build a valid multi-sheet `.xlsx` OOXML workbook buffer asynchronously.
 * NOTE: String cells are stored cleanly in `sharedStrings.xml` WITHOUT prepending `'`
 * (formula-injection neutralization applies strictly to CSV export).
 */
export async function buildXlsxWorkbookBuffer(sheets) {
  const inputSheets = Array.isArray(sheets) && sheets.length > 0
    ? sheets
    : [{ name: 'Sheet1', rows: [['']] }]

  const usedSheetNames = new Set()
  const sharedStrings = []
  const sharedStringIndex = new Map()

  const internString = (raw) => {
    const clean = stripXmlControlChars(raw ?? '')
    const existing = sharedStringIndex.get(clean)
    if (existing !== undefined) return existing
    const idx = sharedStrings.length
    sharedStrings.push(clean)
    sharedStringIndex.set(clean, idx)
    return idx
  }

  const builtSheets = []
  for (let i = 0; i < inputSheets.length; i++) {
    const sheet = inputSheets[i]
    const safeName = sanitizeExcelSheetName(sheet?.name ?? `Sheet${i + 1}`, usedSheetNames)
    const rows = Array.isArray(sheet?.rows) ? sheet.rows : []
    const colWidths = []
    const rowXmlParts = []

    for (let rIdx = 0; rIdx < rows.length; rIdx++) {
      const row = Array.isArray(rows[rIdx]) ? rows[rIdx] : []
      const rowNum = rIdx + 1
      const isHeaderRow = rIdx === 0
      const cellXmlParts = []

      for (let cIdx = 0; cIdx < row.length; cIdx++) {
        const spec = normalizeXlsxCellSpec(row[cIdx], isHeaderRow)
        if (spec.value === null || spec.value === undefined || spec.value === '') continue

        const cellRef = `${indexToColLetters(cIdx)}${rowNum}`
        const isCurrency = spec.type === 'currency'
        const isNumericType = spec.type === 'number' || isCurrency

        if (isNumericType && typeof spec.value === 'number' && Number.isFinite(spec.value)) {
          const styleId = isCurrency ? 2 : 3
          cellXmlParts.push(`<c r="${cellRef}" s="${styleId}"><v>${spec.value}</v></c>`)
          const w = Math.min(42, Math.max(10, String(spec.value).length + 4))
          colWidths[cIdx] = Math.max(colWidths[cIdx] ?? 10, w)
        } else if (typeof spec.value === 'boolean') {
          cellXmlParts.push(`<c r="${cellRef}" t="b"><v>${spec.value ? 1 : 0}</v></c>`)
          colWidths[cIdx] = Math.max(colWidths[cIdx] ?? 10, 10)
        } else {
          const strVal = stripXmlControlChars(String(spec.value))
          const sIdx = internString(strVal)
          const styleAttr = spec.type === 'header' || isHeaderRow ? ' s="1"' : ''
          cellXmlParts.push(`<c r="${cellRef}"${styleAttr} t="s"><v>${sIdx}</v></c>`)
          const w = Math.min(46, Math.max(10, estimateDisplayWidth(strVal) + 3))
          colWidths[cIdx] = Math.max(colWidths[cIdx] ?? 10, w)
        }
      }

      if (cellXmlParts.length > 0) {
        rowXmlParts.push(`<row r="${rowNum}">${cellXmlParts.join('')}</row>`)
      }
    }

    const explicitWidths = Array.isArray(sheet?.colWidths) ? sheet.colWidths : null
    const maxCols = Math.max(colWidths.length, explicitWidths ? explicitWidths.length : 0)
    let colsXml = ''
    if (maxCols > 0) {
      const colDefs = []
      for (let c = 0; c < maxCols; c++) {
        const w = explicitWidths && Number.isFinite(explicitWidths[c])
          ? explicitWidths[c]
          : (colWidths[c] ?? 14)
        colDefs.push(`<col min="${c + 1}" max="${c + 1}" width="${w}" customWidth="1"/>`)
      }
      colsXml = `<cols>${colDefs.join('')}</cols>`
    }

    let mergeCellsXml = ''
    if (Array.isArray(sheet?.merges) && sheet.merges.length > 0) {
      const refs = sheet.merges
        .map((mg) => {
          if (typeof mg === 'string') return mg.trim()
          if (mg && mg.s && mg.e) {
            return `${indexToColLetters(mg.s.c)}${mg.s.r + 1}:${indexToColLetters(mg.e.c)}${mg.e.r + 1}`
          }
          return ''
        })
        .filter(Boolean)
      if (refs.length > 0) {
        mergeCellsXml =
          `<mergeCells count="${refs.length}">` +
          refs.map((ref) => `<mergeCell ref="${escapeXml(ref)}"/>`).join('') +
          '</mergeCells>'
      }
    }

    const worksheetXml =
      '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
      '<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">' +
      colsXml +
      `<sheetData>${rowXmlParts.join('')}</sheetData>` +
      mergeCellsXml +
      '</worksheet>'

    builtSheets.push({
      id: i + 1,
      name: safeName,
      path: `xl/worksheets/sheet${i + 1}.xml`,
      relTarget: `worksheets/sheet${i + 1}.xml`,
      xml: worksheetXml,
    })
  }

  const contentTypesXml =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">' +
    '<Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>' +
    '<Default Extension="xml" ContentType="application/xml"/>' +
    '<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>' +
    '<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>' +
    '<Override PartName="/xl/sharedStrings.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sharedStrings+xml"/>' +
    builtSheets
      .map(
        (s) =>
          `<Override PartName="/${s.path}" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`,
      )
      .join('') +
    '</Types>'

  const rootRelsXml =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    '<Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>' +
    '</Relationships>'

  const workbookXml =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" ' +
    'xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">' +
    '<sheets>' +
    builtSheets
      .map((s) => `<sheet name="${escapeXml(s.name)}" sheetId="${s.id}" r:id="rId${s.id}"/>`)
      .join('') +
    '</sheets>' +
    '</workbook>'

  const workbookRelsXml =
    '<?xml version="1.0" encoding="UTF-8" standalone="yes"?>' +
    '<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">' +
    builtSheets
      .map(
        (s) =>
          `<Relationship Id="rId${s.id}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="${s.relTarget}"/>`,
      )
      .join('') +
    `<Relationship Id="rId${builtSheets.length + 1}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>` +
    `<Relationship Id="rId${builtSheets.length + 2}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/sharedStrings" Target="sharedStrings.xml"/>` +
    '</Relationships>'

  const zipFiles = [
    { name: '[Content_Types].xml', data: TEXT_ENCODER.encode(contentTypesXml) },
    { name: '_rels/.rels', data: TEXT_ENCODER.encode(rootRelsXml) },
    { name: 'xl/workbook.xml', data: TEXT_ENCODER.encode(workbookXml) },
    { name: 'xl/_rels/workbook.xml.rels', data: TEXT_ENCODER.encode(workbookRelsXml) },
    { name: 'xl/styles.xml', data: TEXT_ENCODER.encode(buildStylesXml()) },
    { name: 'xl/sharedStrings.xml', data: TEXT_ENCODER.encode(buildSharedStringsXml(sharedStrings)) },
    ...builtSheets.map((s) => ({ name: s.path, data: TEXT_ENCODER.encode(s.xml) })),
  ]

  return await zipEntries(zipFiles)
}
