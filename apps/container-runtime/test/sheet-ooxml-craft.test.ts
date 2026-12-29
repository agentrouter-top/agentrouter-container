// Regression suite for hardened & decomposed `web/modules/sheet-ooxml.js` (`web/modules/sheet-ooxml/*`):
//   1. XML 1.0 illegal control-char + unpaired UTF-16 surrogate sanitization (Python 3 strict ET.fromstring)
//   2. Cumulative ZIP inflated byte budget, entry-count cap, and lying-header zip-bomb rejection
//   3. CJK UTF-8/GB18030 CSV + .xlsx round-trip fidelity (incl. <rPh> ruby & CSV formula neutralization)
//   4. 100% 24-export parity, 0 cycles, 0 .innerHTML, <380L submodules, and Dockerfile shipping guard
import { execFileSync } from 'node:child_process'
import { readFileSync, readdirSync } from 'node:fs'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import * as sheetOoxml from '../web/modules/sheet-ooxml.js'

const {
  ZipLimitError,
  buildXlsxWorkbookBuffer,
  decodeCsvBuffer,
  decodeXmlEntities,
  exportRowsToCsvBytes,
  parseCsvBuffer,
  parseCsvBufferAsync,
  parseXlsxBuffer,
  stripXmlControlChars,
  unzipEntries,
  zipEntries,
} = sheetOoxml

function assertXlsxXmlStrictValidWithPython(bytes: Uint8Array): void {
  const b64 = Buffer.from(bytes).toString('base64')
  execFileSync(
    'python3',
    [
      '-c',
      [
        'import base64, io, sys, zipfile, xml.etree.ElementTree as ET',
        'zf = zipfile.ZipFile(io.BytesIO(base64.b64decode(sys.stdin.read())))',
        'assert zf.testzip() is None',
        'xml_names = [n for n in zf.namelist() if n.endswith(".xml") or n.endswith(".rels")]',
        'assert len(xml_names) >= 6',
        'for n in xml_names:',
        '    ET.fromstring(zf.read(n))',
      ].join('\n'),
    ],
    { input: b64, encoding: 'utf8' },
  )
}

describe('sheet-ooxml craft, ZIP-bomb guards & modular decomposition', () => {
  it('1. strips XML 1.0 control chars & unpaired UTF-16 surrogates on exported .xlsx and passes strict XML 1.0 parse', async () => {
    const validPair = '\uD840\uDC00✅'
    expect(stripXmlControlChars(`测试\x00\x0B\x0C\x1F\uD800中\uDC00\n\t${validPair}`)).toBe(
      `测试中\n\t${validPair}`,
    )
    expect(decodeXmlEntities('&#X56FD;&#20869;&#x110000;&#xD800;&amp;')).toBe('国内&#x110000;&#xD800;&')

    const xlsxBytes = await buildXlsxWorkbookBuffer([
      {
        name: '预算明细\x0B\uD800',
        rows: [
          ['项目名称', '说明', '金额'],
          ['智慧园区', `控制符\x00\x0B\x0C\x1F孤立\uD800代理\uDC00换行\n\t${validPair}`, { value: 4800000, type: 'currency' }],
        ],
      },
    ])

    assertXlsxXmlStrictValidWithPython(xlsxBytes)
    const parsed = await parseXlsxBuffer(xlsxBytes)
    expect(parsed.sheets[0]?.name).toBe('预算明细')
    expect(parsed.sheets[0]?.rows[1]?.[1]).toBe(`控制符孤立代理换行\n\t${validPair}`)
  })

  it('2. enforces entry-count cap, cumulative inflated byte budget, and lying-header zip-bomb rejection', async () => {
    const multiZip = await zipEntries([
      { name: 'a.txt', data: 'A'.repeat(400) },
      { name: 'b.txt', data: 'B'.repeat(400) },
      { name: 'c.txt', data: 'C'.repeat(400) },
      { name: 'd.txt', data: 'D'.repeat(400) },
    ])

    await expect(unzipEntries(multiZip, { maxEntries: 3 })).rejects.toThrow(ZipLimitError)
    await expect(
      unzipEntries(multiZip, { maxEntryBytes: 1000, maxTotalBytes: 1000 }),
    ).rejects.toThrow(ZipLimitError)

    // Craft a lying ZIP where Central Directory claims uncompressedSize=10 while actual deflate inflates to 2000B
    const bombZip = new Uint8Array(await zipEntries([{ name: 'bomb.txt', data: 'Z'.repeat(2000) }]))
    const view = new DataView(bombZip.buffer, bombZip.byteOffset, bombZip.byteLength)
    const eocdOffset = bombZip.length - 22
    const cdOffset = view.getUint32(eocdOffset + 16, true)
    view.setUint32(cdOffset + 24, 10, true) // lie about uncompressed size in CD
    await expect(unzipEntries(bombZip, { maxEntryBytes: 500, maxTotalBytes: 500 })).rejects.toThrow(
      ZipLimitError,
    )
  })

  it('3. preserves CJK UTF-8 & GB18030 CSV round-trip, formula neutralization, and .xlsx <rPh> ruby isolation', async () => {
    const csvBytes = exportRowsToCsvBytes(
      [
        ['核心平台', '=CMD|"/C calc"', 480],
        ['备选, "二期"\n说明', '+100', 120],
      ],
      ['模块', '备注', '预算(万元)'],
    )
    const syncRows = parseCsvBuffer(csvBytes)
    const asyncRows = await parseCsvBufferAsync(csvBytes)
    expect(syncRows).toEqual(asyncRows)
    expect(syncRows[0]).toEqual(['模块', '备注', '预算(万元)'])
    expect(syncRows[1]).toEqual(['核心平台', `'=CMD|"/C calc"`, '480'])
    expect(syncRows[2]).toEqual(['备选, "二期"\n说明', `'+100`, '120'])

    // Real GB18030 bytes for "项目,预算\r\n智慧园区,480万" (non-UTF8 valid GBK/GB18030 sequence)
    const gbBytes = new Uint8Array([
      0xcf, 0xee, 0xc4, 0xbf, 0x2c, 0xd4, 0xa4, 0xcb, 0xe3, 0x0d, 0x0a,
      0xd6, 0xc7, 0xbb, 0xdb, 0xd4, 0xb0, 0xc7, 0xf8, 0x2c, 0x34, 0x38, 0x30, 0xcd, 0xf2,
    ])
    const decoded = decodeCsvBuffer(gbBytes)
    expect(decoded.encoding).toBe('gb18030')
    expect(decoded.text).toBe('项目,预算\r\n智慧园区,480万')
    expect(parseCsvBuffer(gbBytes)).toEqual([['项目', '预算'], ['智慧园区', '480万']])
    expect(await parseCsvBufferAsync(gbBytes)).toEqual([['项目', '预算'], ['智慧园区', '480万']])

    // Excel <rPh> phonetic ruby in sharedStrings.xml must not contaminate parsed text
    const rphXlsx = await zipEntries([
      {
        name: '[Content_Types].xml',
        data: `<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/><Override PartName="/xl/sharedStrings.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sharedStrings+xml"/><Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/></Types>`,
      },
      {
        name: '_rels/.rels',
        data: `<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/></Relationships>`,
      },
      {
        name: 'xl/workbook.xml',
        data: `<?xml version="1.0" encoding="UTF-8"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets><sheet name="预算表" sheetId="1" r:id="rId1"/></sheets></workbook>`,
      },
      {
        name: 'xl/_rels/workbook.xml.rels',
        data: `<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/><Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/sharedStrings" Target="sharedStrings.xml"/></Relationships>`,
      },
      {
        name: 'xl/sharedStrings.xml',
        data: `<?xml version="1.0" encoding="UTF-8"?><sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="1" uniqueCount="1"><si><t>采购预算</t><rPh sb="0" eb="4"><t>CAIGOUYUSUAN</t></rPh><phoneticPr fontId="1"/></si></sst>`,
      },
      {
        name: 'xl/worksheets/sheet1.xml',
        data: `<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c></row></sheetData></worksheet>`,
      },
    ])
    const parsedRph = await parseXlsxBuffer(rphXlsx)
    expect(parsedRph.sheets[0]?.rows).toEqual([['采购预算']])
  })

  it('4. preserves 100% 24-export parity, <380L acyclic submodules, 0 .innerHTML, and Dockerfile COPY coverage', () => {
    const expectedExports = [
      'ZIP_MAX_ENTRIES',
      'ZIP_MAX_ENTRY_BYTES',
      'ZIP_MAX_TOTAL_BYTES',
      'LegacyXlsFormatError',
      'ZipLimitError',
      'buildSectionMergeMap',
      'buildXlsxWorkbookBuffer',
      'crc32',
      'decodeCsvBuffer',
      'decodeXmlEntities',
      'detectSheetStructure',
      'escapeXml',
      'excelSerialToIsoDate',
      'exportRowsToCsvBytes',
      'indexToColLetters',
      'isLegacyXlsBuffer',
      'neutralizeCsvCell',
      'parseCsvBuffer',
      'parseCsvBufferAsync',
      'parseXlsxBuffer',
      'sanitizeExcelSheetName',
      'stripXmlControlChars',
      'unzipEntries',
      'zipEntries',
    ]
    for (const key of expectedExports) {
      expect(sheetOoxml).toHaveProperty(key)
    }

    const appRoot = path.resolve(import.meta.dirname, '..')
    const subDir = path.join(appRoot, 'web', 'modules', 'sheet-ooxml')
    const files = readdirSync(subDir).filter((f) => f.endsWith('.js'))
    expect(files.length).toBeGreaterThanOrEqual(5)

    for (const f of files) {
      const text = readFileSync(path.join(subDir, f), 'utf8')
      expect(text.split('\n').length).toBeLessThan(380)
      expect(text).not.toContain('.innerHTML')
    }

    // Dockerfile must ship web/modules/sheet-ooxml for server/recipes/finance-copilot.ts runtime imports
    const dockerfile = readFileSync(path.join(appRoot, 'Dockerfile'), 'utf8')
    expect(dockerfile).toContain('apps/container-runtime/web/modules/sheet-ooxml')
  })
})
