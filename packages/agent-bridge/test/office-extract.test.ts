// Unit & MCP JSON-RPC tests for `container_office_extract` (zero-Python structured extractor):
// - .docx (Chinese & English outlines, paginated paragraphs, tables + merged cells, comments, headers/footers, media)
// - .xlsx (workbook summary, sharedStrings/inlineStr/numbers/booleans/errors, formulas, merged cells, validations, pagination)
// - .pptx (presentation slide ordering, tables, speaker notes, overflowRisk, pagination & outlineOnly)
// - .pdf (FlateDecode streams, ToUnicode CMap CJK decoding, outlines, scanned-page warning, encrypted/corrupt graceful errors)
// - Context-budget maxChars truncation + sandbox escape rejection + MCP JSON-RPC round-trip
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, describe, expect, it } from 'vitest'
import type { AgentBridgeClient } from '../src/client.ts'
import type { HeartbeatManager } from '../src/heartbeat.ts'
import { McpStdioServer } from '../src/mcp-server.ts'
import {
  extractDocxFromBuffer,
  extractPdfFromBuffer,
  extractPptxFromBuffer,
  extractXlsxFromBuffer,
  runSandboxOfficeExtract,
  type DocxExtractResult,
  type PdfExtractResult,
  type PptxExtractResult,
  type XlsxExtractResult,
} from '../src/office-extract/index.ts'
import { getProjectSandboxDir } from '../src/sandbox.ts'
import { BRIDGE_MCP_TOOL_COUNT, createBridgeTools } from '../src/tools.ts'
import {
  buildEncryptedPdf,
  buildSyntheticDocx,
  buildSyntheticPdf,
  buildSyntheticPptx,
  buildSyntheticXlsx,
} from './fixtures/office-fixtures.ts'

const tmpDirs: string[] = []

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix))
  tmpDirs.push(dir)
  return dir
}

afterEach(async () => {
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop()!
    await rm(dir, { recursive: true, force: true }).catch(() => {})
  }
})

describe('Zero-Python Multi-Format Office & PDF Extractor (container_office_extract)', () => {
  it('extracts .docx outlines (EN/CN/outlineLvl), paginated paragraphs, tables with merged cells, comments, headers/footers, and media', () => {
    const docx = buildSyntheticDocx()
    const full = extractDocxFromBuffer(docx, 'docs/proposal.docx')

    expect(full.format).toBe('docx')
    expect(full.outline).toEqual([
      { index: 0, level: 1, text: '第一章 项目总体架构', styleId: 'Heading1' },
      { index: 2, level: 2, text: '1.1 系统安全与合规要求', styleId: 'CNH2' },
      { index: 4, level: 3, text: '1.1.1 数据加密与审计规范', styleId: 'CustomSec3' },
    ])
    expect(full.stats.paragraphCount).toBe(6)
    expect(full.stats.tableCount).toBe(2)
    expect(full.stats.commentCount).toBe(2)
    expect(full.paragraphs[1]!.text).toContain('委托甲方：{{client_name}}（正式签署版）')
    expect(full.tables[0]!.hasMergedCells).toBe(true)
    expect(full.tables[1]!.hasMergedCells).toBe(false)
    expect(full.tables[1]!.headers).toEqual(['交付里程碑', '负责人', '交付状态'])
    expect(full.comments[0]).toMatchObject({ id: '1', author: '张评审', text: '请核对客户全称与合同编号。' })
    expect(full.headersFooters.map((h) => h.part)).toEqual(['word/footer1.xml', 'word/header1.xml'])
    expect(full.mediaFiles).toEqual([{ path: 'word/media/stamp.png', sizeBytes: 67 }])

    // Pagination + outlineOnly
    const page1 = extractDocxFromBuffer(docx, 'docs/proposal.docx', { startIndex: 0, limit: 2 })
    expect(page1.paragraphs).toHaveLength(2)
    expect(page1.pagination.hasMore).toBe(true)
    expect(page1.nextCursor).toEqual({ startIndex: 2, limit: 2 })

    const outlineOnly = extractDocxFromBuffer(docx, 'docs/proposal.docx', { outlineOnly: true })
    expect(outlineOnly.paragraphs).toEqual([])
    expect(outlineOnly.outline).toHaveLength(3)
    expect(outlineOnly.tables[1]!.rows).toEqual([])
  })

  it('extracts .xlsx workbook summaries, sharedStrings, inlineStr, numbers, booleans, errors, formulas, merged ranges, validations, and paginated rows', () => {
    const xlsx = buildSyntheticXlsx()
    const full = extractXlsxFromBuffer(xlsx, 'finance/quote.xlsx')

    expect(full.format).toBe('xlsx')
    expect(full.workbookSummary).toHaveLength(2)
    expect(full.workbookSummary[0]).toMatchObject({
      name: '报价汇总',
      rowCount: 4,
      colCount: 4,
      mergedCellRanges: ['A1:D1'],
      formulaCount: 1,
      dataValidationCount: 2,
    })

    const s1 = full.sheets[0]!
    expect(s1.rows[0]!.values[0]).toBe('项目报价汇总表')
    expect(s1.rows[1]!.values).toEqual(['品目名称', '含税单价', '是否必选', '异常校验'])
    expect(s1.rows[2]!.values).toEqual(['云原生网关授权', 128000, true, '#DIV/0!'])
    expect(s1.rows[3]!.values).toEqual(['总计', 128000, false, null])
    expect(s1.formulas).toEqual({ B4: '=SUM(B3:B3)' })

    // Paginated single sheet + includeFormulas=false + maxCols=2
    const paged = extractXlsxFromBuffer(xlsx, 'finance/quote.xlsx', {
      sheets: ['明细表'],
      rowStart: 3,
      rowLimit: 4,
      maxCols: 2,
      includeFormulas: false,
    })
    expect(paged.sheets).toHaveLength(1)
    expect(paged.sheets[0]!.rows.map((r) => r.rowNumber)).toEqual([3, 4, 5, 6])
    expect(paged.sheets[0]!.columns).toEqual(['A', 'B'])
    expect(paged.sheets[0]!.colsTruncated).toBe(true)
    expect(paged.sheets[0]!.hasMoreRows).toBe(true)
    expect(paged.sheets[0]!.formulas).toEqual({})

    const outlineOnly = extractXlsxFromBuffer(xlsx, 'finance/quote.xlsx', { outlineOnly: true })
    expect(outlineOnly.sheets).toEqual([])
    expect(outlineOnly.workbookSummary).toHaveLength(2)
  })

  it('extracts .pptx in presentation order with tables, speaker notes, overflowRisk, pagination, and outlineOnly', () => {
    const pptx = buildSyntheticPptx()
    const full = extractPptxFromBuffer(pptx, 'slides/deck.pptx')

    expect(full.format).toBe('pptx')
    expect(full.slideCount).toBe(3)
    // Presentation order puts slide2.xml first, slide1.xml second, slide3.xml third.
    expect(full.slides[0]!.title).toBe('封面：智能运营方案汇报')
    expect(full.slides[0]!.speakerNotes).toContain('三年 ROI 提升')
    expect(full.slides[0]!.overflowRisk).toBe(false)

    expect(full.slides[1]!.title).toBe('核心指标对比')
    expect(full.slides[1]!.tables).toHaveLength(1)
    expect(full.slides[1]!.tables[0]!.headers).toEqual(['指标', '目标值'])
    expect(full.slides[1]!.tables[0]!.rows).toEqual([['可用性 SLA', '99.99%']])

    expect(full.slides[2]!.title).toBe('风险清单（密集内容页）')
    expect(full.slides[2]!.overflowRisk).toBe(true)

    const paged = extractPptxFromBuffer(pptx, 'slides/deck.pptx', { slideStart: 1, slideEnd: 2 })
    expect(paged.slides).toHaveLength(2)
    expect(paged.pagination.hasMore).toBe(true)
    expect(paged.nextCursor).toEqual({ slideStart: 3, slideEnd: 3 })

    const outlineOnly = extractPptxFromBuffer(pptx, 'slides/deck.pptx', { outlineOnly: true })
    expect(outlineOnly.slides).toEqual([])
    expect(outlineOnly.outline).toHaveLength(3)
    expect(outlineOnly.outline[2]!.overflowRisk).toBe(true)
  })

  it('extracts .pdf FlateDecode streams, CJK ToUnicode CMap, outlines, scanned-page warnings, and handles encrypted/corrupt PDFs safely', () => {
    const pdf = buildSyntheticPdf()
    const full = extractPdfFromBuffer(pdf, 'contracts/master.pdf')

    expect(full.format).toBe('pdf')
    expect(full.error).toBeNull()
    expect(full.pageCount).toBe(3)
    expect(full.outlines).toEqual([
      { level: 1, title: '1. Executive Summary' },
      { level: 1, title: '中文章节' },
    ])
    expect(full.pages[0]!.text).toContain('Executive Proposal (2026)')
    expect(full.pages[0]!.text).toContain('Total Budget: $120,000')
    expect(full.pages[1]!.text).toContain('合同金额')
    expect(full.pages[1]!.text).toContain('一万元')
    expect(full.pages[2]!.scannedSuspected).toBe(true)
    expect(full.scannedSuspectedPages).toEqual([3])
    expect(full.warnings.some((w) => w.includes('OCR'))).toBe(true)

    // Pagination + outlineOnly
    const page1Only = extractPdfFromBuffer(pdf, 'contracts/master.pdf', { pageStart: 1, pageEnd: 1 })
    expect(page1Only.pages).toHaveLength(1)
    expect(page1Only.pagination.hasMore).toBe(true)
    expect(page1Only.nextCursor).toEqual({ pageStart: 2, pageEnd: 2 })

    const outlineOnly = extractPdfFromBuffer(pdf, 'contracts/master.pdf', { outlineOnly: true })
    expect(outlineOnly.pages).toEqual([])
    expect(outlineOnly.outlines).toHaveLength(2)

    // Encrypted & corrupt PDFs never crash uncaught
    const enc = extractPdfFromBuffer(buildEncryptedPdf(), 'locked.pdf')
    expect(enc.encrypted).toBe(true)
    expect(enc.error).toMatch(/encrypted/i)

    const corrupt = extractPdfFromBuffer(Buffer.from('NOT_A_PDF_PAYLOAD'), 'broken.pdf')
    expect(corrupt.error).toMatch(/Invalid PDF/i)
    expect(corrupt.pageCount).toBe(0)
  })

  it('enforces maxChars context budget truncation and rejects sandbox path escape', async () => {
    const sandboxDir = await makeTempDir('ar-office-extract-')
    await writeFile(path.join(sandboxDir, 'dense.pptx'), buildSyntheticPptx())

    const tight = (await runSandboxOfficeExtract({
      sandboxDir,
      filePath: 'dense.pptx',
      maxChars: 500,
    })) as PptxExtractResult
    expect(tight.truncated).toBe(true)
    expect(tight.hint).toMatch(/maxChars=500/)

    await expect(
      runSandboxOfficeExtract({
        sandboxDir,
        filePath: '../escape.docx',
      }),
    ).rejects.toThrow(/out-of-sandbox|symlink/i)
  })

  it('registers container_office_extract & container_docx_patch (BRIDGE_MCP_TOOL_COUNT === 61) and round-trips over MCP JSON-RPC', async () => {
    const workDir = await makeTempDir('ar-office-mcp-')
    const projectId = 'prj_office_mcp_01'
    const sandboxDir = getProjectSandboxDir(workDir, projectId)
    await mkdir(path.join(sandboxDir, 'inputs'), { recursive: true })
    await writeFile(path.join(sandboxDir, 'inputs', 'proposal.docx'), buildSyntheticDocx())
    await writeFile(path.join(sandboxDir, 'inputs', 'budget.xlsx'), buildSyntheticXlsx())
    await writeFile(path.join(sandboxDir, 'inputs', 'contract.pdf'), buildSyntheticPdf())

    const tools = createBridgeTools({
      client: {} as AgentBridgeClient,
      heartbeats: {} as HeartbeatManager,
      workDir,
    })
    expect(BRIDGE_MCP_TOOL_COUNT).toBeGreaterThanOrEqual(63)
    expect(tools).toHaveLength(BRIDGE_MCP_TOOL_COUNT)

    const input = new PassThrough()
    const output = new PassThrough()
    const mcp = new McpStdioServer({ tools, input, output })
    const rpcCall = async (method: string, params: Record<string, unknown>, id: number) => {
      const chunks: string[] = []
      const onData = (buf: Buffer) => chunks.push(buf.toString('utf8'))
      output.on('data', onData)
      try {
        await mcp.handleLine(JSON.stringify({ jsonrpc: '2.0', id, method, params }))
      } finally {
        output.off('data', onData)
      }
      return JSON.parse(chunks.join('').trim()) as { result: Record<string, unknown> }
    }

    const listed = (await rpcCall('tools/list', {}, 1)).result.tools as Array<{ name: string }>
    expect(listed).toHaveLength(BRIDGE_MCP_TOOL_COUNT)
    expect(listed.some((t) => t.name === 'container_office_extract')).toBe(true)
    expect(listed.some((t) => t.name === 'container_docx_patch')).toBe(true)

    const docxRes = (
      await rpcCall(
        'tools/call',
        { name: 'container_office_extract', arguments: { projectId, filePath: 'inputs/proposal.docx' } },
        2,
      )
    ).result.structuredContent as DocxExtractResult
    expect(docxRes.format).toBe('docx')
    expect(docxRes.outline).toHaveLength(3)

    const xlsxRes = (
      await rpcCall(
        'tools/call',
        { name: 'container_office_extract', arguments: { projectId, filePath: 'inputs/budget.xlsx', sheets: ['报价汇总'] } },
        3,
      )
    ).result.structuredContent as XlsxExtractResult
    expect(xlsxRes.sheets[0]!.formulas).toEqual({ B4: '=SUM(B3:B3)' })

    const pdfRes = (
      await rpcCall(
        'tools/call',
        { name: 'container_office_extract', arguments: { projectId, filePath: 'inputs/contract.pdf' } },
        4,
      )
    ).result.structuredContent as PdfExtractResult
    expect(pdfRes.pages[1]!.text).toContain('合同金额')
    expect(pdfRes.scannedSuspectedPages).toEqual([3])
  })
})
