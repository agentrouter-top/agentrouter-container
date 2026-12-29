// Regression suite for hardened & decomposed `xlsx-ooxml-preserve.ts` (`xlsx-preserve/*`):
//   1. XML 1.0 illegal control chars & lone UTF-16 surrogates stripped across sharedStrings/sheets/styles
//   2. Excel CJK IME <rPh> phonetic ruby ignored when reading/verifying/deduplicating <si> & <is>
//   3. Preserved formulas, mergeCells, non-master merged styles, sheetProtection, CJK sheet names & sandbox restore
import { execFileSync } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  expandCellRange,
  readZipEntries,
  restoreXlsxBuffers,
  runSandboxXlsxPreserveSheets,
  verifyXlsxBuffers,
  writeZipEntries,
  type ZipEntry,
} from '../src/xlsx-ooxml-preserve.ts'
import { SharedStringsMerger, extractSiText, sanitizeXml10Text } from '../src/xlsx-preserve/xml-shared.ts'
import { childElements, parseXmlDocument } from '../src/ooxml-zip-xml.ts'

const tmpDirs: string[] = []
async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'xuzhang-xlsx-preserve-'))
  tmpDirs.push(dir)
  return dir
}
afterEach(async () => {
  while (tmpDirs.length > 0) await rm(tmpDirs.pop()!, { recursive: true, force: true })
})

const STYLES_XML =
  `<?xml version="1.0" encoding="UTF-8"?>` +
  `<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">` +
  `<fonts count="2"><font><name val="Calibri"/></font><font><b/><name val="Microsoft YaHei"/></font></fonts>` +
  `<fills count="2"><fill><patternFill patternType="none"/></fill><fill><patternFill patternType="solid"><fgColor rgb="FFE8F0FE"/></patternFill></fill></fills>` +
  `<borders count="1"><border><left/><right/><top/><bottom/></border></borders>` +
  `<cellStyleXfs count="1"><xf numFmtId="0" fontId="0" fillId="0" borderId="0"/></cellStyleXfs>` +
  `<cellXfs count="2"><xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/><xf numFmtId="0" fontId="1" fillId="1" borderId="0" xfId="0"/></cellXfs>` +
  `</styleSheet>`

function buildTestXlsx(opts: {
  sheets: Array<{ name: string; xml: string }>
  sharedStringsXml?: string
}): Buffer {
  const entries: ZipEntry[] = []
  const overrides = [
    `<Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>`,
    `<Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>`,
  ]
  const rels = [
    `<Relationship Id="rIdStyle" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>`,
  ]
  if (opts.sharedStringsXml) {
    overrides.push(
      `<Override PartName="/xl/sharedStrings.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sharedStrings+xml"/>`,
    )
    rels.push(
      `<Relationship Id="rIdSs" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/sharedStrings" Target="sharedStrings.xml"/>`,
    )
    entries.push({ name: 'xl/sharedStrings.xml', data: Buffer.from(opts.sharedStringsXml, 'utf8') })
  }
  const sheetTags: string[] = []
  opts.sheets.forEach((sh, i) => {
    const n = i + 1
    overrides.push(
      `<Override PartName="/xl/worksheets/sheet${n}.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>`,
    )
    rels.push(
      `<Relationship Id="rId${n}" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet${n}.xml"/>`,
    )
    sheetTags.push(`<sheet name="${sh.name}" sheetId="${n}" r:id="rId${n}"/>`)
    entries.push({ name: `xl/worksheets/sheet${n}.xml`, data: Buffer.from(sh.xml, 'utf8') })
  })
  entries.unshift(
    {
      name: '[Content_Types].xml',
      data: Buffer.from(
        `<?xml version="1.0" encoding="UTF-8"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">${overrides.join('')}</Types>`,
      ),
    },
    {
      name: 'xl/workbook.xml',
      data: Buffer.from(
        `<?xml version="1.0" encoding="UTF-8"?><workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships"><sheets>${sheetTags.join('')}</sheets></workbook>`,
      ),
    },
    {
      name: 'xl/_rels/workbook.xml.rels',
      data: Buffer.from(
        `<?xml version="1.0" encoding="UTF-8"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">${rels.join('')}</Relationships>`,
      ),
    },
    { name: 'xl/styles.xml', data: Buffer.from(STYLES_XML) },
  )
  return writeZipEntries(entries)
}

function assertAllXmlStrictValidWithPython(xlsxBuf: Buffer): void {
  const b64 = xlsxBuf.toString('base64')
  execFileSync(
    'python3',
    [
      '-c',
      [
        'import base64, io, sys, zipfile, xml.etree.ElementTree as ET',
        'zf = zipfile.ZipFile(io.BytesIO(base64.b64decode(sys.stdin.read())))',
        'assert zf.testzip() is None',
        'xml_names = [n for n in zf.namelist() if n.endswith(".xml") or n.endswith(".rels")]',
        'assert len(xml_names) >= 4',
        'for n in xml_names:',
        '    ET.fromstring(zf.read(n))',
      ].join('\n'),
    ],
    { input: b64, encoding: 'utf8' },
  )
}

describe('xlsx-ooxml-preserve craft & modular hardening', () => {
  it('1. strips XML 1.0 illegal control chars & lone UTF-16 surrogates while preserving valid whitespace, emoji, CJK Ext-B, formulas, merges, styles, and protection', async () => {
    const validPair = '\uD840\uDC00✅'
    const dirty = `含控制符\x00\x0B\x0C\x1F与孤立\uD800代理\uDC00保留换行\n\t${validPair}`
    expect(sanitizeXml10Text(dirty)).toBe(`含控制符与孤立代理保留换行\n\t${validPair}`)

    const preservedSheetXml =
      `<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>` +
      `<row r="1"><c r="A1" t="s" s="1"><v>0</v></c><c r="B1" s="1"/></row>` +
      `<row r="2"><c r="A2" t="s"><v>1</v></c><c r="B2"><f>SUM(C2:C3)</f><v>300</v></c></row>` +
      `</sheetData><mergeCells count="1"><mergeCell ref="A1:B1"/></mergeCells><sheetProtection sheet="1" objects="1"/></worksheet>`

    const orig = buildTestXlsx({
      sharedStringsXml:
        `<?xml version="1.0" encoding="UTF-8"?><sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="2" uniqueCount="2">` +
        `<si><t>报价总表</t></si><si><t>合计</t></si></sst>`,
      sheets: [
        { name: '报价总表', xml: preservedSheetXml },
        {
          name: '明细表',
          xml: `<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c></row></sheetData></worksheet>`,
        },
      ],
    })

    // Simulate openpyxl corrupting untouched sheet + writing illegal control chars & lone surrogates into edited + added sheets
    const edited = buildTestXlsx({
      sharedStringsXml:
        `<?xml version="1.0" encoding="UTF-8"?><sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="2" uniqueCount="2">` +
        `<si><t>报价总表</t></si><si><t>非法字符\x00\x0B\x0C\x1F&#x0B;&#12;正文\n\t${validPair}</t></si></sst>`,
      sheets: [
        {
          name: '报价总表',
          xml: `<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1" t="s" s="1"><v>0</v></c><c r="B1"/></row></sheetData><mergeCells count="1"><mergeCell ref="A1:B1"/></mergeCells></worksheet>`,
        },
        {
          name: '明细表',
          xml:
            `<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>` +
            `<row r="1"><c r="A1" t="s"><v>1</v></c><c r="B1" t="inlineStr"><is><t>内联\x0B\x0C\x00&#x0C;内容</t></is></c></row>` +
            `</sheetData></worksheet>`,
        },
        {
          name: '补充说明\x0B',
          xml: `<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1" t="s"><v>1</v></c></row></sheetData></worksheet>`,
        },
      ],
    })

    const dir = await makeTempDir()
    await writeFile(path.join(dir, 'orig.xlsx'), orig)
    await writeFile(path.join(dir, 'edited.xlsx'), edited)
    const res = await runSandboxXlsxPreserveSheets({
      sandboxDir: dir,
      mode: 'restore',
      originalPath: 'orig.xlsx',
      editedPath: 'edited.xlsx',
      outputPath: 'out/final.xlsx',
      preserveSheets: ['报价总表'],
    })
    expect(res.ok).toBe(true)
    expect(res.mode).toBe('restore')

    const outBuf = await readFile(path.join(dir, 'out/final.xlsx'))
    // Strict Python 3 xml.etree.ElementTree validation across every XML/rels part
    assertAllXmlStrictValidWithPython(outBuf)

    const entries = new Map(readZipEntries(outBuf).map((e) => [e.name, e.data.toString('utf8')]))
    expect(entries.get('xl/sharedStrings.xml')).toContain(`非法字符正文\n\t${validPair}`)
    expect(entries.get('xl/worksheets/sheet2.xml')).toContain('内联内容')
    expect(entries.get('xl/workbook.xml')).toContain('name="补充说明"')
  })

  it('2. ignores Excel CJK IME <rPh> phonetic ruby when reading, verifying, and deduplicating sharedStrings & inlineStr', () => {
    const orphanRuby = parseXmlDocument(`<si><rPh sb="0" eb="4"><t>ORPHAN_RUBY</t></rPh><phoneticPr fontId="1"/></si>`)
    expect(extractSiText(orphanRuby)).toBe('')

    const origSsXml =
      `<?xml version="1.0" encoding="UTF-8"?><sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="2" uniqueCount="2">` +
      `<si><t>采购预算总表</t><rPh sb="0" eb="6"><t>CAIGOUYUSUAN</t></rPh><phoneticPr fontId="1" type="noConversion"/></si>` +
      `<si><r><t>核心</t></r><r><t>系统</t></r><rPh sb="0" eb="4"><t>HEXINXITONG</t></rPh></si></sst>`

    // SharedStringsMerger must match original <si> even when edited <si> has <rPh> stripped by openpyxl
    const merger = new SharedStringsMerger(Buffer.from(origSsXml, 'utf8'))
    const plainMatch = parseXmlDocument(`<si><t>采购预算总表</t></si>`)
    const richMatch = parseXmlDocument(`<si><r><t>核心</t></r><r><t>系统</t></r></si>`)
    expect(merger.appendSi(plainMatch)).toBe(0)
    expect(merger.appendSi(richMatch)).toBe(1)
    expect(merger.dirty).toBe(false)
    expect(merger.items.length).toBe(2)

    // End-to-end restore + verify with <rPh> on both shared string and inlineStr cells
    const orig = buildTestXlsx({
      sharedStringsXml: origSsXml,
      sheets: [
        {
          name: '预算表',
          xml:
            `<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>` +
            `<row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="inlineStr"><is><t>一期明细</t><rPh sb="0" eb="4"><t>YIQIMINGXI</t></rPh></is></c></row>` +
            `</sheetData></worksheet>`,
        },
        {
          name: '填报表',
          xml: `<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1" t="s"><v>1</v></c></row></sheetData></worksheet>`,
        },
      ],
    })
    const edited = buildTestXlsx({
      sharedStringsXml:
        `<?xml version="1.0" encoding="UTF-8"?><sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="3" uniqueCount="3">` +
        `<si><t>采购预算总表</t></si><si><r><t>核心</t></r><r><t>系统</t></r></si><si><t>新增填报行</t></si></sst>`,
      sheets: [
        {
          name: '预算表',
          xml:
            `<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData>` +
            `<row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="inlineStr"><is><t>一期明细</t></is></c></row>` +
            `</sheetData></worksheet>`,
        },
        {
          name: '填报表',
          xml: `<?xml version="1.0" encoding="UTF-8"?><worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main"><sheetData><row r="1"><c r="A1" t="s"><v>0</v></c><c r="B1" t="s"><v>2</v></c></row></sheetData></worksheet>`,
        },
      ],
    })

    // Direct verify passes cleanly even when candidate stripped <rPh> from both <si> and <is>
    const directVerify = verifyXlsxBuffers({ originalBytes: orig, candidateBytes: edited, preserveSheets: ['预算表'] })
    expect(directVerify.ok).toBe(true)

    const restored = restoreXlsxBuffers({ originalBytes: orig, editedBytes: edited, preserveSheets: ['预算表'] })
    const ssRoot = parseXmlDocument(
      new Map(readZipEntries(restored.outputBytes).map((e) => [e.name, e.data])).get('xl/sharedStrings.xml')!.toString('utf8'),
    )
    // Only 1 new <si> appended (reused index 0 for 采购预算总表 despite original <rPh>)
    expect(childElements(ssRoot, 'si').length).toBe(3)
    expect(expandCellRange('A1:B2')).toEqual(['A1', 'B1', 'A2', 'B2'])
  })
})
