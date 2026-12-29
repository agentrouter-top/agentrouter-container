import { deflateRawSync } from 'node:zlib'
import { describe, expect, it } from 'vitest'

// @ts-expect-error Untyped isomorphic browser/Node ESM module
import { ZipLimitError, crc32, unzipEntries, zipEntries } from '../web/modules/sheet-ooxml/zip-codec.js'
import { normalizeDateString, normalizeSheetRows, parseYuanToFen } from '../web/modules/sheet-reconcile.js'
// @ts-expect-error Untyped isomorphic browser/Node ESM module
import { parseIsoDateUtcMs } from '../web/modules/sheet-reconcile/parse-and-format.js'

function buildCustomZip(
  specs: Array<{
    name: string
    payload: Uint8Array
    uncompressedSize: number
    method: number
    crc: number
    flags?: number
    aliasOffset?: number
  }>,
): Uint8Array {
  const enc = new TextEncoder()
  const localParts: Uint8Array[] = []
  const cdParts: Uint8Array[] = []
  let localOffset = 0
  let cdSize = 0
  const offsets: number[] = []

  for (const s of specs) {
    const nameBytes = enc.encode(s.name)
    const flags = s.flags ?? 0
    let entryLocalOffset: number
    if (s.aliasOffset !== undefined) {
      entryLocalOffset = s.aliasOffset
    } else {
      entryLocalOffset = localOffset
      const lh = new Uint8Array(30 + nameBytes.length)
      const lv = new DataView(lh.buffer)
      lv.setUint32(0, 0x04034b50, true)
      lv.setUint16(4, 20, true)
      lv.setUint16(6, flags, true)
      lv.setUint16(8, s.method, true)
      lv.setUint32(14, s.crc >>> 0, true)
      lv.setUint32(18, s.payload.length >>> 0, true)
      lv.setUint32(22, s.uncompressedSize >>> 0, true)
      lv.setUint16(26, nameBytes.length, true)
      lh.set(nameBytes, 30)
      localParts.push(lh, s.payload)
      localOffset += lh.length + s.payload.length
    }
    offsets.push(entryLocalOffset)

    const cd = new Uint8Array(46 + nameBytes.length)
    const cv = new DataView(cd.buffer)
    cv.setUint32(0, 0x02014b50, true)
    cv.setUint16(4, 20, true)
    cv.setUint16(6, 20, true)
    cv.setUint16(8, flags, true)
    cv.setUint16(10, s.method, true)
    cv.setUint32(16, s.crc >>> 0, true)
    cv.setUint32(20, s.payload.length >>> 0, true)
    cv.setUint32(24, s.uncompressedSize >>> 0, true)
    cv.setUint16(28, nameBytes.length, true)
    cv.setUint32(42, entryLocalOffset >>> 0, true)
    cd.set(nameBytes, 46)
    cdParts.push(cd)
    cdSize += cd.length
  }

  const eocd = new Uint8Array(22)
  const ev = new DataView(eocd.buffer)
  ev.setUint32(0, 0x06054b50, true)
  ev.setUint16(8, specs.length, true)
  ev.setUint16(10, specs.length, true)
  ev.setUint32(12, cdSize >>> 0, true)
  ev.setUint32(16, localOffset >>> 0, true)

  const out = new Uint8Array(localOffset + cdSize + 22)
  let pos = 0
  for (const p of localParts) { out.set(p, pos); pos += p.length }
  for (const p of cdParts) { out.set(p, pos); pos += p.length }
  out.set(eocd, pos)
  return out
}

describe('Round-2 Eval Bundle C — P1 Security & Accounting Hardening', () => {
  it('1. Rejects overlapping localHeaderOffset alias ZIP bombs, >100x compression-ratio bombs, and zeroed CRC-32 on non-empty entries', async () => {
    // (a) Overlapping localHeaderOffset alias attack (exact #1543 repro: 4 entries aliased to offset 0)
    const rawSmall = new TextEncoder().encode('hello overlap test payload')
    const deflatedSmall = new Uint8Array(deflateRawSync(rawSmall))
    const validCrc = crc32(rawSmall)
    const overlapZip = buildCustomZip([
      { name: 'a.xml', payload: deflatedSmall, uncompressedSize: rawSmall.length, method: 8, crc: validCrc },
      { name: 'b.xml', payload: deflatedSmall, uncompressedSize: rawSmall.length, method: 8, crc: validCrc, aliasOffset: 0 },
    ])
    await expect(unzipEntries(overlapZip)).rejects.toThrow(/Overlapping or duplicate ZIP local header range/)
    await expect(unzipEntries(overlapZip)).rejects.toBeInstanceOf(ZipLimitError)

    // (b) High compression-ratio bomb (>100x on >1 MiB entry: 2 MiB zeros compresses to ~2 KB -> ~1000x)
    const zeros2M = new Uint8Array(2 * 1024 * 1024)
    const deflatedZeros = new Uint8Array(deflateRawSync(zeros2M))
    const ratioBombZip = buildCustomZip([
      { name: 'bomb.xml', payload: deflatedZeros, uncompressedSize: zeros2M.length, method: 8, crc: crc32(zeros2M) },
    ])
    await expect(unzipEntries(ratioBombZip)).rejects.toThrow(/compression ratio guard/)
    await expect(unzipEntries(ratioBombZip)).rejects.toBeInstanceOf(ZipLimitError)

    // (c) Zeroed CRC-32 bypass on non-empty entry (flags bit 3 == 0) MUST fail CRC verification
    const zeroCrcZip = buildCustomZip([
      { name: 'tampered.xml', payload: deflatedSmall, uncompressedSize: rawSmall.length, method: 8, crc: 0, flags: 0 },
    ])
    await expect(unzipEntries(zeroCrcZip)).rejects.toThrow(/ZIP CRC-32 mismatch/)

    // (d) Legitimate empty entry (0 bytes, CRC=0) + normal entries still unpack cleanly
    const legitZip = await zipEntries([
      { name: 'empty.txt', data: new Uint8Array(0) },
      { name: 'sheet1.xml', data: rawSmall },
    ])
    const unpacked = await unzipEntries(legitZip)
    expect(unpacked.get('empty.txt')?.length).toBe(0)
    expect(new TextDecoder().decode(unpacked.get('sheet1.xml'))).toBe('hello overlap test payload')
  })

  it('2. Flips negative inflow (贷方发生额 < 0 credit reversal / 冲正) to outflow instead of positive inflow', () => {
    const normalized = normalizeSheetRows({
      sheetName: '银行流水明细',
      rows: [
        ['交易日期', '对方户名', '摘要', '借方发生额', '贷方发生额'],
        ['2026-02-28', '测试供应商A', '正常收款', '', '500.00'],
        ['2026-02-28', '测试供应商B', '贷方冲正', '', '-500.00'],
        ['2026-02-28', '测试供应商C', '借方冲正', '-300.00', ''],
        ['2026-02-28', '测试供应商D', '正常付款', '800.00', ''],
      ],
    })

    expect(normalized.rows).toHaveLength(4)
    expect(normalized.rows[0]).toMatchObject({ counterparty: '测试供应商A', direction: 'inflow', amountFen: 50_000 })
    expect(normalized.rows[1]).toMatchObject({ counterparty: '测试供应商B', direction: 'outflow', amountFen: 50_000 })
    expect(normalized.rows[2]).toMatchObject({ counterparty: '测试供应商C', direction: 'inflow', amountFen: 30_000 })
    expect(normalized.rows[3]).toMatchObject({ counterparty: '测试供应商D', direction: 'outflow', amountFen: 80_000 })
  })

  it('3. Parses fullwidth digits ０-９, fullwidth E/e, -(1,234.56) negatives, and fullwidth Chinese dates cleanly', () => {
    // Fullwidth digits & signs
    expect(parseYuanToFen('－１,２３４.５６')).toBe(-123_456)
    expect(parseYuanToFen('（１,２３４.５６）')).toBe(-123_456)
    expect(parseYuanToFen('-(1,234.56)')).toBe(-123_456)
    expect(parseYuanToFen('－(１,２３４．５６)')).toBe(-123_456)
    expect(parseYuanToFen('+(1,234.56)')).toBe(-123_456)
    expect(parseYuanToFen('¥１,２３４.５６')).toBe(123_456)
    expect(parseYuanToFen('１.２３Ｅ３')).toBe(123_000)
    expect(parseYuanToFen('１.２３ｅ２')).toBe(12_300)
    expect(parseYuanToFen('-(0.00)')).toBe(0)
    expect(Object.is(parseYuanToFen('-(0.00)'), -0)).toBe(false)
    // Malformed double-minus stays rejected
    expect(parseYuanToFen('--100')).toBeNull()

    // Fullwidth dates normalize cleanly to ISO YYYY-MM-DD and validate against Gregorian calendar
    expect(normalizeDateString('２０２６年０２月２８日')).toBe('2026-02-28')
    expect(parseIsoDateUtcMs(normalizeDateString('２０２６年０２月２８日'))).not.toBeNull()
    expect(normalizeDateString('２０２６／０２／２８')).toBe('2026-02-28')
    expect(normalizeDateString('２０２６０２２８')).toBe('2026-02-28')
    expect(parseIsoDateUtcMs(normalizeDateString('２０２６年０２月３０日'))).toBeNull()
  })
})
