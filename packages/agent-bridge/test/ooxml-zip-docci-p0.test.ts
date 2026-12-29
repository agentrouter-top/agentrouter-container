// Regression suite for P0 #1 (OOXML ZIP-bomb, XML 1.0 control-char & entity safety)
// and P0 #2 (Doc-CI & Doc-Linter Chinese placeholders, placeholder-strip before numeric scan & .docx extraction).
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { crc32, deflateRawSync } from 'node:zlib'
import { afterEach, describe, expect, it } from 'vitest'
import { evaluateDocCi } from '@agentrouter-top/container-protocol'
import { runSandboxDocCi } from '../src/doc-ci.ts'
import { runSandboxDocLint } from '../src/doc-linter.ts'
import { runSandboxDocxPatch } from '../src/docx-patch/index.ts'
import { extractDocxFromBuffer } from '../src/office-extract/index.ts'
import {
  MAX_ZIP_ENTRIES,
  decodeXmlEntities,
  escapeXmlAttr,
  escapeXmlText,
  readZipEntries,
  writeZipEntries,
} from '../src/ooxml-zip-xml.ts'

const tmpDirs: string[] = []

async function makeTempDir(prefix = 'ar-p0-ooxml-'): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix))
  tmpDirs.push(dir)
  return dir
}

function buildPreDeflatedZip(
  items: ReadonlyArray<{ name: string; payload: Buffer; rawLen: number; checksum: number }>,
): Buffer {
  const localParts: Buffer[] = []
  const centralParts: Buffer[] = []
  let offset = 0
  for (const item of items) {
    const nameBuf = Buffer.from(item.name, 'utf8')
    const localHdr = Buffer.alloc(30)
    localHdr.writeUInt32LE(0x04034b50, 0)
    localHdr.writeUInt16LE(20, 4)
    localHdr.writeUInt16LE(8, 8)
    localHdr.writeUInt32LE(item.checksum >>> 0, 14)
    localHdr.writeUInt32LE(item.payload.length, 18)
    localHdr.writeUInt32LE(item.rawLen, 22)
    localHdr.writeUInt16LE(nameBuf.length, 26)
    localParts.push(localHdr, nameBuf, item.payload)

    const cdHdr = Buffer.alloc(46)
    cdHdr.writeUInt32LE(0x02014b50, 0)
    cdHdr.writeUInt16LE(20, 4)
    cdHdr.writeUInt16LE(20, 6)
    cdHdr.writeUInt16LE(8, 10)
    cdHdr.writeUInt32LE(item.checksum >>> 0, 16)
    cdHdr.writeUInt32LE(item.payload.length, 20)
    cdHdr.writeUInt32LE(item.rawLen, 24)
    cdHdr.writeUInt16LE(nameBuf.length, 28)
    cdHdr.writeUInt32LE(offset, 42)
    centralParts.push(cdHdr, nameBuf)
    offset += localHdr.length + nameBuf.length + item.payload.length
  }
  const cdBuf = Buffer.concat(centralParts)
  const eocd = Buffer.alloc(22)
  eocd.writeUInt32LE(0x06054b50, 0)
  eocd.writeUInt16LE(items.length, 8)
  eocd.writeUInt16LE(items.length, 10)
  eocd.writeUInt32LE(cdBuf.length, 12)
  eocd.writeUInt32LE(offset, 16)
  return Buffer.concat([...localParts, cdBuf, eocd])
}

function buildMinimalDocx(paragraphs: readonly string[]): Buffer {
  const body = paragraphs.map((p) => `<w:p><w:r><w:t>${p}</w:t></w:r></w:p>`).join('')
  const xml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main">
  <w:body>${body}</w:body>
</w:document>`
  return writeZipEntries([
    {
      name: '[Content_Types].xml',
      data: Buffer.from(
        '<?xml version="1.0" encoding="UTF-8" standalone="yes"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="xml" ContentType="application/xml"/></Types>',
        'utf8',
      ),
    },
    { name: 'word/document.xml', data: Buffer.from(xml, 'utf8') },
  ])
}

afterEach(async () => {
  while (tmpDirs.length > 0) {
    await rm(tmpDirs.pop()!, { recursive: true, force: true })
  }
})

describe('P0 #1: OOXML ZIP-Bomb Hardening, XML 1.0 Control-Char Stripping & Entity Safety', () => {
  it('rejects 245KB -> 240MB multi-entry zip-bomb, spoofed headers, CRC mismatch, entry cap, bounds & overlaps', () => {
    // 1. 4 x 60 MiB zeros (~245 KB compressed -> 240 MiB inflated) -> rejected
    const raw60Mb = Buffer.alloc(60 * 1024 * 1024)
    const def60Mb = deflateRawSync(raw60Mb, { level: 6 })
    const crc60Mb = crc32(raw60Mb) >>> 0
    const bombZip = buildPreDeflatedZip(
      ['word/a.xml', 'word/b.xml', 'word/c.xml', 'word/d.xml'].map((name) => ({
        name,
        payload: def60Mb,
        rawLen: raw60Mb.length,
        checksum: crc60Mb,
      })),
    )
    expect(bombZip.length).toBeLessThan(512 * 1024)
    expect(() => readZipEntries(bombZip)).toThrow(/compression-ratio|uncompressed size|inflated budget/i)

    // 2. Spoofed header claiming uncompressedSize=10, crc=0 while inflating to 20 MiB -> rejected
    const def20Mb = deflateRawSync(Buffer.alloc(20 * 1024 * 1024), { level: 1 })
    const spoofedZip = buildPreDeflatedZip([
      { name: 'word/document.xml', payload: def20Mb, rawLen: 10, checksum: 0 },
    ])
    expect(() => readZipEntries(spoofedZip)).toThrow(/compression-ratio|size mismatch|CRC-32/i)

    // 3. Cumulative >128 MiB across <10 MiB entries (bypassing per-entry ratio guard) -> rejected
    const raw8Mb = Buffer.alloc(8 * 1024 * 1024, 0x41)
    const def8Mb = deflateRawSync(raw8Mb, { level: 1 })
    const crc8Mb = crc32(raw8Mb) >>> 0
    const cumulativeZip = buildPreDeflatedZip(
      Array.from({ length: 17 }, (_, i) => ({
        name: `part${i}.bin`,
        payload: def8Mb,
        rawLen: raw8Mb.length,
        checksum: crc8Mb,
      })),
    )
    expect(() => readZipEntries(cumulativeZip)).toThrow(/maximum total uncompressed size|inflated budget/i)

    // 4. CRC-32 tampering on valid ZIP -> rejected
    const validZip = writeZipEntries([{ name: 'a.txt', data: Buffer.from('hello world', 'utf8') }])
    const tamperedCrc = Buffer.from(validZip)
    const cdPos = tamperedCrc.readUInt32LE(tamperedCrc.length - 6)
    tamperedCrc.writeUInt32LE((tamperedCrc.readUInt32LE(cdPos + 16) ^ 0xdeadbeef) >>> 0, cdPos + 16)
    expect(() => readZipEntries(tamperedCrc)).toThrow(/CRC-32 mismatch/i)

    // 5. Entry count > MAX_ZIP_ENTRIES -> rejected
    const tooManyEocd = Buffer.alloc(22)
    tooManyEocd.writeUInt32LE(0x06054b50, 0)
    tooManyEocd.writeUInt16LE(MAX_ZIP_ENTRIES + 1, 8)
    tooManyEocd.writeUInt16LE(MAX_ZIP_ENTRIES + 1, 10)
    expect(() => readZipEntries(tooManyEocd)).toThrow(/maximum safe entry count/i)

    // 6. Duplicate/overlapping localHeaderOffset ranges -> rejected
    const twoEntry = writeZipEntries([
      { name: 'a.txt', data: Buffer.from('alpha', 'utf8') },
      { name: 'b.txt', data: Buffer.from('beta', 'utf8') },
    ])
    const overlapZip = Buffer.from(twoEntry)
    const cdStart = overlapZip.readUInt32LE(overlapZip.length - 6)
    const firstCdLen = 46 + overlapZip.readUInt16LE(cdStart + 28)
    overlapZip.writeUInt32LE(0, cdStart + firstCdLen + 42)
    expect(() => readZipEntries(overlapZip)).toThrow(/Overlapping or duplicate/i)

    // 7. Out-of-bounds compressedSize past cdOffset -> rejected
    const oobZip = Buffer.from(validZip)
    const oobCdPos = oobZip.readUInt32LE(oobZip.length - 6)
    oobZip.writeUInt32LE(999999, oobCdPos + 20)
    expect(() => readZipEntries(oobZip)).toThrow(/Invalid ZIP entry data bounds/i)
  })

  it('strips XML 1.0 illegal control chars & lone surrogates in escapeXmlText/Attr and docx_patch', async () => {
    const dirty = '含控制符\x00\x0B\x0C\x1F\uFFFE\uFFFF\uD800文本\t\n\r😀&<>"'
    const escapedText = escapeXmlText(dirty)
    expect(escapedText).toBe('含控制符文本\t\n\r😀&amp;&lt;&gt;"')
    expect(escapedText).not.toMatch(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/)

    const escapedAttr = escapeXmlAttr('val\x0B\x0C"a"\n')
    expect(escapedAttr).toBe('val&quot;a&quot;&#10;')

    const dir = await makeTempDir('ar-docx-ctrl-')
    await writeFile(path.join(dir, 'tpl.docx'), buildMinimalDocx(['甲方：{{A}}']))
    const patchRes = await runSandboxDocxPatch({
      sandboxDir: dir,
      mode: 'patch',
      originalPath: 'tpl.docx',
      outputPath: 'out.docx',
      replacements: { '{{A}}': '含控制符\x0B\x0C\x00文本' },
    })
    expect(patchRes.ok).toBe(true)

    const outEntries = readZipEntries(await readFile(path.join(dir, 'out.docx')))
    const docXml = outEntries.find((e) => e.name === 'word/document.xml')!.data.toString('utf8')
    expect(docXml).toContain('含控制符文本')
    expect(docXml).not.toMatch(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\uFFFE\uFFFF]/)
  })

  it('decodes uppercase hex XML entities (&#X56FD;) and safely guards out-of-range entities (&#x110000;)', () => {
    expect(decodeXmlEntities('中&#X56FD;企&#x4E1A;&#22269;')).toBe('中国企业国')
    expect(() => decodeXmlEntities('bad &#x110000; &#xD800; &#999999999;')).not.toThrow()
    expect(decodeXmlEntities('bad &#x110000;')).toBe('bad &#x110000;')

    const docxBuf = buildMinimalDocx(['中&#X56FD;企业 边界测试 &#x110000; 正常文本'])
    const extracted = extractDocxFromBuffer(docxBuf, 'entity.docx')
    expect(extracted.paragraphs[0]?.text).toContain('中国企业')
    expect(extracted.paragraphs[0]?.text).toContain('&#x110000;')
  })
})

describe('P0 #2: Doc-CI & Doc-Linter Chinese Placeholders, Numeric Strip & .docx Extraction', () => {
  it('detects [待替换：...], [待确认：...], 【待补充】, 【待完善】, 【待核实】, XX万元, XXXX年XX月XX日 with 0 fake numeric conflicts', async () => {
    const content = [
      '# 技术方案',
      '拟派人数：[待替换：15人]，上线计划：[待替换：2026年]。',
      '项目背景：[待确认：需甲方提供]，附件清单：【待补充】【待完善】【待核实】。',
      '估算总价：XX万元，签约日期：XXXX年XX月XX日。',
      '正常链接不应误报：[待确认事项清单](refs/open.md)，待确认的正常叙述与 XGBoost 模型。',
    ].join('\n')

    const ciRes = evaluateDocCi({
      configLoaded: true,
      configPath: '.docci.json',
      config: {
        version: 1,
        rules: [
          { id: 'ph', type: 'no_placeholder_tokens', severity: 'error', enabled: true, options: {} },
          { id: 'num', type: 'numeric_consistency', severity: 'error', enabled: true, options: {} },
        ],
      },
      documents: [{ label: 'proposal.md', content }],
    })

    const phFindings = ciRes.findings.filter((f) => f.rule === 'no_placeholder_tokens')
    const numFindings = ciRes.findings.filter((f) => f.rule === 'numeric_consistency')
    const matched = phFindings.map((f) => f.matched)

    expect(matched).toContain('[待替换：15人]')
    expect(matched).toContain('[待替换：2026年]')
    expect(matched).toContain('[待确认：需甲方提供]')
    expect(matched).toContain('【待补充】')
    expect(matched).toContain('【待完善】')
    expect(matched).toContain('【待核实】')
    expect(matched).toContain('XX万元')
    expect(matched).toContain('XXXX年XX月XX日')
    expect(matched).not.toContain('[待确认事项清单]')
    expect(numFindings).toHaveLength(0)

    const dir = await makeTempDir('ar-lint-ph-')
    await writeFile(path.join(dir, 'proposal.md'), content, 'utf8')
    const lintRes = await runSandboxDocLint({ sandboxDir: dir, paths: ['proposal.md'] })
    const lintMatched = lintRes.issues
      .filter((i) => i.rule === 'unresolved-placeholder')
      .map((i) => i.matched)
    expect(lintMatched).toContain('[待替换：15人]')
    expect(lintMatched).toContain('【待完善】')
    expect(lintMatched).toContain('XX万元')
    expect(lintMatched).toContain('XXXX年XX月XX日')
    expect(lintMatched).not.toContain('[待确认事项清单]')
  })

  it('extracts readable text from .docx targets in runSandboxDocCi instead of reading raw ZIP UTF-8 bytes', async () => {
    const dir = await makeTempDir('ar-docci-docx-')
    await writeFile(
      path.join(dir, 'dirty.docx'),
      buildMinimalDocx(['项目交付方案', '待完善章节：【待补充】TBD', '项目预算：888万元']),
    )
    await writeFile(
      path.join(dir, 'clean.docx'),
      buildMinimalDocx(['项目交付方案', '项目预算：500万元']),
    )

    const rules = [
      { id: 'ph', type: 'no_placeholder_tokens' as const, severity: 'error' as const, enabled: true, options: {} },
      {
        id: 'num',
        type: 'numeric_consistency' as const,
        severity: 'error' as const,
        enabled: true,
        options: { facts: { 项目预算: '500万元' } },
      },
    ]

    const dirtyRes = await runSandboxDocCi({
      sandboxDir: dir,
      paths: ['dirty.docx'],
      rulesOverride: rules,
    })
    expect(dirtyRes.ok).toBe(false)
    expect(dirtyRes.findings.some((f) => f.rule === 'no_placeholder_tokens' && f.matched === '【待补充】')).toBe(true)
    expect(dirtyRes.findings.some((f) => f.rule === 'no_placeholder_tokens' && f.matched === 'TBD')).toBe(true)
    expect(dirtyRes.findings.some((f) => f.rule === 'numeric_consistency' && f.matched?.includes('888万元'))).toBe(true)

    const cleanRes = await runSandboxDocCi({
      sandboxDir: dir,
      paths: ['clean.docx'],
      rulesOverride: rules,
    })
    expect(cleanRes.ok).toBe(true)
    expect(cleanRes.findings).toHaveLength(0)
  })
})
