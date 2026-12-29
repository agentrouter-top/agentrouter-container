import { deflateSync } from 'node:zlib'
import { describe, expect, it } from 'vitest'
import { applyDocxTablePatches } from '../src/docx-patch/tables.ts'
import {
  replacePlaceholdersInXmlRoot,
  scanRemainingPlaceholdersInXmlRoot,
} from '../src/docx-patch/runs.ts'
import { extractDocxFromBuffer } from '../src/office-extract/docx.ts'
import { decodeBytesWithCMap, parseToUnicodeCMap } from '../src/office-extract/pdf-cmap.ts'
import { extractPdfFromBuffer } from '../src/office-extract/pdf.ts'
import { extractXlsxFromBuffer } from '../src/office-extract/xlsx.ts'
import {
  parseXmlDocument,
  serializeXmlDocument,
  writeZipEntries,
} from '../src/ooxml-zip-xml.ts'

function buildDocx(parts: Record<string, string>): Buffer {
  return writeZipEntries(
    Object.entries(parts).map(([name, xml]) => ({
      name,
      data: Buffer.from(xml, 'utf8'),
    })),
  )
}

function buildMinimalInlineFontPdf(): Buffer {
  const cmap1 = [
    '/CIDInit /ProcSet findresource begin',
    '12 dict begin begincmap',
    '1 begincodespacerange <0000> <FFFF> endcodespacerange',
    '2 beginbfchar',
    '<004E> <4E2D>',
    '<004F> <56FD>',
    'endbfchar',
    'endcmap CMapName currentdict /CMap defineresource pop end end',
  ].join('\n')
  const cmap2 = [
    '/CIDInit /ProcSet findresource begin',
    '12 dict begin begincmap',
    '1 begincodespacerange <0000> <FFFF> endcodespacerange',
    '2 beginbfchar',
    '<0001> <6D4B>',
    '<0002> <8BD5>',
    'endbfchar',
    'endcmap CMapName currentdict /CMap defineresource pop end end',
  ].join('\n')
  const contentStream = deflateSync(
    Buffer.from('BT /F1 12 Tf <004E004F> Tj /F2 12 Tf <00010002> Tj ET', 'latin1'),
  )
  const cmap1Z = deflateSync(Buffer.from(cmap1, 'latin1'))
  const cmap2Z = deflateSync(Buffer.from(cmap2, 'latin1'))

  const objects: Array<{ num: number; body: Buffer }> = [
    { num: 1, body: Buffer.from('<< /Type /Catalog /Pages 2 0 R >>', 'latin1') },
    { num: 2, body: Buffer.from('<< /Type /Pages /Kids [3 0 R] /Count 1 >>', 'latin1') },
    {
      num: 3,
      body: Buffer.from(
        '<< /Type /Page /Parent 2 0 R /Resources << /Font << /F1 << /Type /Font /Subtype /Type0 /ToUnicode 5 0 R >> /F2 6 0 R >> >> /Contents 4 0 R >>',
        'latin1',
      ),
    },
    {
      num: 4,
      body: Buffer.concat([
        Buffer.from(`<< /Length ${contentStream.length} /Filter /FlateDecode >>\nstream\n`, 'latin1'),
        contentStream,
        Buffer.from('\nendstream', 'latin1'),
      ]),
    },
    {
      num: 5,
      body: Buffer.concat([
        Buffer.from(`<< /Length ${cmap1Z.length} /Filter /FlateDecode >>\nstream\n`, 'latin1'),
        cmap1Z,
        Buffer.from('\nendstream', 'latin1'),
      ]),
    },
    { num: 6, body: Buffer.from('<< /Type /Font /Subtype /Type0 /ToUnicode 7 0 R >>', 'latin1') },
    {
      num: 7,
      body: Buffer.concat([
        Buffer.from(`<< /Length ${cmap2Z.length} /Filter /FlateDecode >>\nstream\n`, 'latin1'),
        cmap2Z,
        Buffer.from('\nendstream', 'latin1'),
      ]),
    },
  ]

  const chunks: Buffer[] = [Buffer.from('%PDF-1.4\n', 'latin1')]
  const offsets: number[] = [0]
  let cursor = chunks[0]!.length

  for (const obj of objects) {
    offsets[obj.num] = cursor
    const head = Buffer.from(`${obj.num} 0 obj\n`, 'latin1')
    const tail = Buffer.from('\nendobj\n', 'latin1')
    chunks.push(head, obj.body, tail)
    cursor += head.length + obj.body.length + tail.length
  }

  const xrefOffset = cursor
  let xref = `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`
  for (let i = 1; i <= objects.length; i += 1) {
    xref += `${String(offsets[i]!).padStart(10, '0')} 00000 n \n`
  }
  const trailer = `${xref}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xrefOffset}\n%%EOF\n`
  chunks.push(Buffer.from(trailer, 'latin1'))
  return Buffer.concat(chunks)
}

describe('P1 Doc Engine Fixes: docx-patch & office-extract', () => {
  it('appendRows preserves full column count after merged rows and strips cloned vMerge/gridSpan flags', () => {
    const docXml = `<?xml version="1.0" encoding="UTF-8"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>
    <w:tbl>
      <w:tblGrid><w:gridCol w:w="1000"/><w:gridCol w:w="2500"/><w:gridCol w:w="2000"/><w:gridCol w:w="1500"/></w:tblGrid>
      <w:tr><w:trPr><w:tblHeader/></w:trPr>
        <w:tc><w:p><w:r><w:t>序号</w:t></w:r></w:p></w:tc>
        <w:tc><w:p><w:r><w:t>模块</w:t></w:r></w:p></w:tc>
        <w:tc><w:p><w:r><w:t>预算</w:t></w:r></w:p></w:tc>
        <w:tc><w:p><w:r><w:t>状态</w:t></w:r></w:p></w:tc>
      </w:tr>
      <w:tr>
        <w:tc><w:tcPr><w:vMerge w:val="restart"/></w:tcPr><w:p><w:r><w:t>01</w:t></w:r></w:p></w:tc>
        <w:tc><w:p><w:r><w:t>底座</w:t></w:r></w:p></w:tc>
        <w:tc><w:p><w:r><w:t>200万</w:t></w:r></w:p></w:tc>
        <w:tc><w:p><w:r><w:t>完成</w:t></w:r></w:p></w:tc>
      </w:tr>
      <w:tr>
        <w:tc><w:tcPr><w:gridSpan w:val="3"/><w:vMerge/></w:tcPr><w:p><w:r><w:t>合并小计</w:t></w:r></w:p></w:tc>
        <w:tc><w:p><w:r><w:t>200万</w:t></w:r></w:p></w:tc>
      </w:tr>
    </w:tbl>
    <w:tbl>
      <w:tblGrid><w:gridCol w:w="2000"/><w:gridCol w:w="2000"/><w:gridCol w:w="2000"/></w:tblGrid>
      <w:tr>
        <w:tc><w:tcPr><w:gridSpan w:val="3"/></w:tcPr><w:p><w:r><w:t>全合并表头</w:t></w:r></w:p></w:tc>
      </w:tr>
    </w:tbl>
  </w:body>
</w:document>`
    const root = parseXmlDocument(docXml)
    const reports = applyDocxTablePatches(root, [
      { tableIndex: 0, appendRows: [['02', '安全加固', '180万', '待验收']] },
      { tableIndex: 1, appendRows: [['A', 'B', 'C']] },
    ])
    expect(reports[0]!.rowsAppended).toBe(1)
    expect(reports[0]!.finalRowCount).toBe(4)
    expect(reports[1]!.rowsAppended).toBe(1)

    const outXml = serializeXmlDocument(root).toString('utf8')
    const extracted = extractDocxFromBuffer(
      buildDocx({ 'word/document.xml': outXml }),
      'merged-append.docx',
    )
    expect(extracted.tables[0]!.rows[2]).toEqual(['02', '安全加固', '180万', '待验收'])
    expect(extracted.tables[1]!.rows[0]).toEqual(['A', 'B', 'C'])

    // Appended row must contain zero cloned <w:vMerge> or <w:gridSpan>
    const appendedRowXml = outXml.slice(outXml.indexOf('安全加固') - 200, outXml.indexOf('待验收') + 80)
    expect(appendedRowXml).not.toContain('vMerge')
    expect(appendedRowXml).not.toContain('gridSpan')
  })

  it('patches and scans inline <w:sdt><w:sdtContent> placeholders cleanly without double-patching block SDTs', () => {
    const docXml = `<?xml version="1.0" encoding="UTF-8"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>
    <w:p>
      <w:r><w:t>客户：</w:t></w:r>
      <w:sdt>
        <w:sdtPr><w:alias w:val="Client"/></w:sdtPr>
        <w:sdtContent><w:r><w:rPr><w:b/></w:rPr><w:t>{{client_name}}</w:t></w:r></w:sdtContent>
      </w:sdt>
    </w:p>
    <w:p>
      <w:r><w:t>预算：{{</w:t></w:r>
      <w:sdt><w:sdtContent><w:r><w:t>budget</w:t></w:r></w:sdtContent></w:sdt>
      <w:r><w:t>}}，待定：</w:t></w:r>
      <w:sdt><w:sdtContent><w:r><w:t>{{leftover_sdt}}</w:t></w:r></w:sdtContent></w:sdt>
    </w:p>
    <w:sdt>
      <w:sdtContent>
        <w:p><w:r><w:t>区块：{{client_name}}</w:t></w:r></w:p>
      </w:sdtContent>
    </w:sdt>
  </w:body>
</w:document>`
    const root = parseXmlDocument(docXml)
    const summary = replacePlaceholdersInXmlRoot(root, {
      client_name: '华能数科集团',
      budget: '500万元',
    })
    expect(summary.total).toBe(3)
    expect(summary.byKey).toEqual({ client_name: 2, budget: 1 })

    const remaining = scanRemainingPlaceholdersInXmlRoot(root, 'word/document.xml')
    expect(remaining).toEqual([{ token: '{{leftover_sdt}}', part: 'word/document.xml', count: 1 }])

    const outXml = serializeXmlDocument(root).toString('utf8')
    expect(outXml).toContain('<w:b/>')
    expect(outXml).toContain('华能数科集团')
    expect(outXml).toContain('500万元')
  })

  it('aligns nested table indexing 1-to-1 between office-extract and docx-patch and extracts real footnotes/endnotes', () => {
    const docXml = `<?xml version="1.0" encoding="UTF-8"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>
    <w:p><w:r><w:t>正文段落</w:t></w:r></w:p>
    <w:tbl>
      <w:tr><w:tc><w:p><w:r><w:t>外层表头</w:t></w:r></w:p></w:tc></w:tr>
      <w:tr>
        <w:tc>
          <w:p><w:r><w:t>外层单元格</w:t></w:r></w:p>
          <w:tbl>
            <w:tr><w:tc><w:p><w:r><w:t>嵌套表头</w:t></w:r></w:p></w:tc></w:tr>
            <w:tr><w:tc><w:p><w:r><w:t>嵌套数值88万</w:t></w:r></w:p></w:tc></w:tr>
          </w:tbl>
        </w:tc>
      </w:tr>
    </w:tbl>
    <w:tbl>
      <w:tr><w:tc><w:p><w:r><w:t>后置表头</w:t></w:r></w:p></w:tc></w:tr>
      <w:tr><w:tc><w:p><w:r><w:t>原始值</w:t></w:r></w:p></w:tc></w:tr>
    </w:tbl>
  </w:body>
</w:document>`
    const footnotesXml = `<?xml version="1.0" encoding="UTF-8"?>
<w:footnotes xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:footnote w:type="separator" w:id="-1"><w:p><w:r><w:separator/></w:r></w:p></w:footnote>
  <w:footnote w:type="continuationSeparator" w:id="0"><w:p><w:r><w:t>ignore</w:t></w:r></w:p></w:footnote>
  <w:footnote w:id="1"><w:p><w:r><w:t>注1：报价含13%增值税。</w:t></w:r></w:p></w:footnote>
</w:footnotes>`
    const endnotesXml = `<?xml version="1.0" encoding="UTF-8"?>
<w:endnotes xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:endnote w:type="separator" w:id="-1"><w:p><w:r><w:separator/></w:r></w:p></w:endnote>
  <w:endnote w:id="1"><w:p><w:r><w:t>尾注：依据GB/T 9704执行。</w:t></w:r></w:p></w:endnote>
</w:endnotes>`

    const initialBuf = buildDocx({
      'word/document.xml': docXml,
      'word/footnotes.xml': footnotesXml,
      'word/endnotes.xml': endnotesXml,
    })
    const extracted = extractDocxFromBuffer(initialBuf, 'nested.docx')
    expect(extracted.tables).toHaveLength(3)
    expect(extracted.tables[0]!.headers).toEqual(['外层表头'])
    expect(extracted.tables[1]!.headers).toEqual(['嵌套表头'])
    expect(extracted.tables[1]!.rows).toEqual([['嵌套数值88万']])
    expect(extracted.tables[2]!.headers).toEqual(['后置表头'])
    expect(extracted.footnotes).toEqual([
      { id: '1', kind: 'footnote', text: '注1：报价含13%增值税。' },
      { id: '1', kind: 'endnote', text: '尾注：依据GB/T 9704执行。' },
    ])
    expect(extracted.stats.footnoteCount).toBe(2)

    // Patching tableIndex=2 from office-extract hits the exact same table in docx-patch!
    const root = parseXmlDocument(docXml)
    applyDocxTablePatches(root, [
      { tableIndex: 2, cellUpdates: [{ row: 1, col: 0, text: '精准更新后置表' }] },
    ])
    const reExtracted = extractDocxFromBuffer(
      buildDocx({ 'word/document.xml': serializeXmlDocument(root).toString('utf8') }),
      'nested-patched.docx',
    )
    expect(reExtracted.tables[1]!.rows).toEqual([['嵌套数值88万']])
    expect(reExtracted.tables[2]!.rows).toEqual([['精准更新后置表']])
  })

  it('excludes Excel CJK IME <rPh> phonetic ruby from both sharedStrings and inlineStr cells', () => {
    const xlsxBuf = buildDocx({
      'xl/workbook.xml': `<?xml version="1.0"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="预算" sheetId="1" r:id="rId1"/></sheets></workbook>`,
      'xl/_rels/workbook.xml.rels': `<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Target="worksheets/sheet1.xml"/></Relationships>`,
      'xl/sharedStrings.xml': `<?xml version="1.0"?><sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><si><t>采购预算总表</t><rPh sb="0" eb="6"><t>CAIGOUYUSUAN</t></rPh><phoneticPr fontId="1"/></si><si><r><t>项目</t></r><r><t>金额</t></r><rPh sb="0" eb="2"><t>XIANGMU</t></rPh></si></sst>`,
      'xl/worksheets/sheet1.xml': `<?xml version="1.0"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>1</v></c><c r="C1" t="inlineStr"><is><t>审批通过</t><rPh sb="0" eb="4"><t>SHENPI</t></rPh></is></c></row></sheetData></worksheet>`,
    })
    const res = extractXlsxFromBuffer(xlsxBuf, 'budget.xlsx')
    expect(res.sheets[0]!.rows[0]!.values).toEqual(['采购预算总表', '项目金额', '审批通过'])
  })

  it('advances 2-byte PDF CMap by min(keyHexLengths) without phase drift and decodes inline /Font dicts', () => {
    const cmap = parseToUnicodeCMap(`
      4 beginbfchar
      <004E> <4E2D>
      <004F> <56FD>
      <0050> <65B9>
      <0051> <6848>
      endbfchar
    `)
    // Unmapped 2-byte CIDs 0341 and 4100 contain ASCII 0x41 ('A') and must advance by 4 hex chars (2 bytes)
    const decoded = decodeBytesWithCMap(Buffer.from('0341004E004F410000500051', 'hex'), cmap)
    expect(decoded).toBe('中国方案')

    // 1-byte CMap still keeps printable ASCII fallback
    const oneByteCmap = parseToUnicodeCMap('1 beginbfchar\n<01> <4E2D>\nendbfchar')
    expect(decodeBytesWithCMap(Buffer.from('01204142', 'hex'), oneByteCmap)).toBe('中 AB')

    // Inline /Font << ... /ToUnicode 5 0 R >> + indirect /F2 6 0 R in same page /Resources
    const pdfRes = extractPdfFromBuffer(buildMinimalInlineFontPdf(), 'inline-font.pdf')
    expect(pdfRes.error).toBeNull()
    expect(pdfRes.pages[0]!.text).toContain('中国')
    expect(pdfRes.pages[0]!.text).toContain('测试')
  })
})
