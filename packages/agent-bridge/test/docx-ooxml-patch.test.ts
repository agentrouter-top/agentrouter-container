// Unit & MCP JSON-RPC tests for `container_docx_patch` (OOXML lossless DOCX template patcher):
// - Split-run `{{...}}` replacement across `<w:r><w:t>` & `<w:proofErr>` preserving first run's `<w:rPr>`
// - Surrounding run styles & `xml:space="preserve"` preserved
// - Header/footer replacement + `includeHeadersFooters: false` opt-out
// - Surgical table cell updates (`cellUpdates`) + cloned-style row append (`appendRows`) by index & anchorText
// - 100% byte-identical SHA-256 preservation of `word/media/stamp.png`, `word/styles.xml`, theme, numbering, comments, rels
// - `verify` mode parity proof (both PASS and tampered-entry FAIL) + remaining placeholders report + MCP JSON-RPC round-trip
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, describe, expect, it } from 'vitest'
import type { AgentBridgeClient } from '../src/client.ts'
import { runSandboxDocxPatch, type DocxPatchResult } from '../src/docx-patch/index.ts'
import type { HeartbeatManager } from '../src/heartbeat.ts'
import { McpStdioServer } from '../src/mcp-server.ts'
import { extractDocxFromBuffer } from '../src/office-extract/index.ts'
import {
  childElements,
  firstChildElement,
  getAttr,
  getElementText,
  parseXmlDocument,
  readZipEntries,
  writeZipEntries,
} from '../src/ooxml-zip-xml.ts'
import { getProjectSandboxDir } from '../src/sandbox.ts'
import { createBridgeTools } from '../src/tools.ts'
import { buildSyntheticDocx, SYNTHETIC_STAMP_PNG } from './fixtures/office-fixtures.ts'

const tmpDirs: string[] = []

async function makeTempDir(prefix: string): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), prefix))
  tmpDirs.push(dir)
  return dir
}

function sha256(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex')
}

afterEach(async () => {
  while (tmpDirs.length > 0) {
    const dir = tmpDirs.pop()!
    await rm(dir, { recursive: true, force: true }).catch(() => {})
  }
})

describe('OOXML Lossless DOCX Template Patcher (container_docx_patch)', () => {
  it('coalesces split-run placeholders preserving <w:rPr>, patches headers/footers & tables, keeps untouched ZIP parts 100% byte-identical, and reports remaining placeholders', async () => {
    const sandboxDir = await makeTempDir('ar-docx-patch-')
    const origBuf = buildSyntheticDocx()
    await writeFile(path.join(sandboxDir, 'template.docx'), origBuf)

    const result = await runSandboxDocxPatch({
      sandboxDir,
      mode: 'patch',
      originalPath: 'template.docx',
      outputPath: 'deliverables/patched.docx',
      replacements: {
        client_name: '星河数智科技有限公司',
        '{{project_code}}': ' AR-2026-008 ',
        LEGACY_CORP: '星河集团',
        doc_version: 'v2.4',
      },
      tablePatches: [
        {
          anchorText: '交付里程碑',
          cellUpdates: [{ row: 1, col: 1, text: '李明' }],
          appendRows: [
            ['M2 安全验收', '王芳', '计划中'],
            ['M3 正式上线', '赵强', '待启动'],
          ],
        },
      ],
    })

    expect(result.ok).toBe(true)
    expect(result.untouchedPartsVerified.verified).toBe(true)
    expect(result.untouchedPartsVerified.mismatches).toEqual([])
    expect(result.replacementsApplied.byKey).toMatchObject({
      client_name: 2, // document.xml + header1.xml
      '{{project_code}}': 1,
      LEGACY_CORP: 1,
      doc_version: 1,
    })
    expect(result.replacementsApplied.byPart).toEqual({
      'word/document.xml': 3,
      'word/header1.xml': 1,
      'word/footer1.xml': 1,
    })
    expect(result.tablesPatched).toEqual([
      {
        tableIndex: 1,
        matchedBy: 'anchorText',
        cellUpdatesApplied: 1,
        rowsAppended: 2,
        finalRowCount: 4,
      },
    ])
    expect(result.remainingPlaceholders).toEqual(['{{sign_date}}'])

    // Inspect patched XML structure directly to prove <w:rPr>, <w:tcPr>, and xml:space="preserve".
    const patchedBuf = await readFile(path.join(sandboxDir, 'deliverables/patched.docx'))
    const origEntries = new Map(readZipEntries(origBuf).map((e) => [e.name, e.data]))
    const patchedEntries = new Map(readZipEntries(patchedBuf).map((e) => [e.name, e.data]))

    // 100% byte-identical untouched entries including stamp PNG & styles.xml
    for (const part of [
      'word/media/stamp.png',
      'word/styles.xml',
      'word/numbering.xml',
      'word/theme/theme1.xml',
      'word/comments.xml',
      '[Content_Types].xml',
      '_rels/.rels',
      'word/_rels/document.xml.rels',
    ]) {
      expect(patchedEntries.get(part)).toBeDefined()
      expect(sha256(patchedEntries.get(part)!)).toBe(sha256(origEntries.get(part)!))
    }
    expect(patchedEntries.get('word/media/stamp.png')!.equals(SYNTHETIC_STAMP_PNG)).toBe(true)

    const docRoot = parseXmlDocument(patchedEntries.get('word/document.xml')!.toString('utf8'))
    const body = firstChildElement(docRoot, 'body')!
    const paragraphs = childElements(body, 'p')

    // Paragraph 1: split-run {{client_name}} replaced inside first matched run keeping <w:b/> & color 1A56DB,
    // while run 0 keeps <w:i/> and trailing run keeps <w:u w:val="single"/>.
    const p1Runs = childElements(paragraphs[1]!, 'r')
    expect(p1Runs.length).toBe(3)
    expect(firstChildElement(firstChildElement(p1Runs[0]!, 'rPr')!, 'i')).toBeDefined()
    expect(getElementText(firstChildElement(p1Runs[1]!, 't')!)).toBe('星河数智科技有限公司')
    const matchedRPr = firstChildElement(p1Runs[1]!, 'rPr')!
    expect(firstChildElement(matchedRPr, 'b')).toBeDefined()
    expect(getAttr(firstChildElement(matchedRPr, 'color')!, 'val')).toBe('1A56DB')
    expect(firstChildElement(firstChildElement(p1Runs[2]!, 'rPr')!, 'u')).toBeDefined()
    expect(getElementText(firstChildElement(p1Runs[2]!, 't')!)).toBe('（正式签署版）')

    // Paragraph 3: replacement with leading/trailing spaces has xml:space="preserve"
    const p3Runs = childElements(paragraphs[3]!, 'r')
    expect(p3Runs.some((r) => getElementText(firstChildElement(r, 't')!).includes(' AR-2026-008 '))).toBe(true)

    // Table 1: cloned rows preserve <w:tcPr> shading/width & <w:rPr><w:sz w:val="20"/></w:rPr>
    const tables = childElements(body, 'tbl')
    const targetTbl = tables[1]!
    const trs = childElements(targetTbl, 'tr')
    expect(trs).toHaveLength(4)
    const appendedRow = trs[2]!
    const firstAppendedCell = childElements(appendedRow, 'tc')[0]!
    const tcPr = firstChildElement(firstAppendedCell, 'tcPr')!
    expect(getAttr(firstChildElement(tcPr, 'shd')!, 'fill')).toBe('F8FAFC')
    const appendedRunPr = firstChildElement(
      firstChildElement(firstChildElement(firstAppendedCell, 'p')!, 'r')!,
      'rPr',
    )!
    expect(getAttr(firstChildElement(appendedRunPr, 'sz')!, 'val')).toBe('20')

    // Verify extracted text matches end-to-end
    const extracted = extractDocxFromBuffer(patchedBuf, 'deliverables/patched.docx')
    expect(extracted.headersFooters.find((h) => h.part === 'word/header1.xml')?.text).toBe(
      '星河数智科技有限公司 — 技术方案书',
    )
    expect(extracted.headersFooters.find((h) => h.part === 'word/footer1.xml')?.text).toBe(
      '机密文档 | 版本 v2.4',
    )
    expect(extracted.tables[1]!.rows).toEqual([
      ['M1 架构冻结', '李明', '进行中'],
      ['M2 安全验收', '王芳', '计划中'],
      ['M3 正式上线', '赵强', '待启动'],
    ])
  })

  it('respects includeHeadersFooters: false and detects tampered untouched assets in verify mode', async () => {
    const sandboxDir = await makeTempDir('ar-docx-verify-')
    const origBuf = buildSyntheticDocx()
    await writeFile(path.join(sandboxDir, 'orig.docx'), origBuf)

    const patched = await runSandboxDocxPatch({
      sandboxDir,
      mode: 'patch',
      originalPath: 'orig.docx',
      outputPath: 'out.docx',
      includeHeadersFooters: false,
      replacements: { client_name: '测试公司', doc_version: 'v9' },
    })
    expect(patched.modifiedParts).toEqual(['word/document.xml'])
    expect(patched.remainingPlaceholders).toEqual([
      '{{client_name}}',
      '{{doc_version}}',
      '{{project_code}}',
      '{{sign_date}}',
    ])

    // Verify mode passes cleanly on legitimate patched file
    const verifyOk = await runSandboxDocxPatch({
      sandboxDir,
      mode: 'verify',
      originalPath: 'orig.docx',
      editedPath: 'out.docx',
    })
    expect(verifyOk.ok).toBe(true)
    expect(verifyOk.untouchedPartsVerified.verified).toBe(true)
    expect(verifyOk.modifiedParts).toEqual(['word/document.xml'])

    // Tamper with word/media/stamp.png -> verify mode MUST flag mismatch!
    const entries = readZipEntries(await readFile(path.join(sandboxDir, 'out.docx'))).map((e) =>
      e.name === 'word/media/stamp.png' ? { name: e.name, data: Buffer.from('CORRUPTED_STAMP') } : e,
    )
    await writeFile(path.join(sandboxDir, 'tampered.docx'), writeZipEntries(entries))

    const verifyFail = await runSandboxDocxPatch({
      sandboxDir,
      mode: 'verify',
      originalPath: 'orig.docx',
      editedPath: 'tampered.docx',
    })
    expect(verifyFail.ok).toBe(false)
    expect(verifyFail.untouchedPartsVerified.verified).toBe(false)
    expect(verifyFail.untouchedPartsVerified.mismatches).toEqual(['word/media/stamp.png'])
  })

  it('rejects sandbox path escape and round-trips container_docx_patch over MCP JSON-RPC', async () => {
    const workDir = await makeTempDir('ar-docx-mcp-')
    const projectId = 'prj_docx_mcp_01'
    const sandboxDir = getProjectSandboxDir(workDir, projectId)
    await mkdir(sandboxDir, { recursive: true })
    await writeFile(path.join(sandboxDir, 'tpl.docx'), buildSyntheticDocx())

    await expect(
      runSandboxDocxPatch({
        sandboxDir,
        mode: 'patch',
        originalPath: 'tpl.docx',
        outputPath: '../escape.docx',
      }),
    ).rejects.toThrow(/out-of-sandbox|symlink/i)

    const tools = createBridgeTools({
      client: {} as AgentBridgeClient,
      heartbeats: {} as HeartbeatManager,
      workDir,
    })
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

    const patchRes = (
      await rpcCall(
        'tools/call',
        {
          name: 'container_docx_patch',
          arguments: {
            projectId,
            mode: 'patch',
            originalPath: 'tpl.docx',
            outputPath: 'final/contract.docx',
            replacements: {
              client_name: '中科智联',
              project_code: 'ZK-01',
              sign_date: '2026-12-29',
              doc_version: 'v1.0',
            },
            tablePatches: [{ tableIndex: 1, appendRows: [['M2 验收', '陈工', '已完成']] }],
          },
        },
        1,
      )
    ).result.structuredContent as DocxPatchResult

    expect(patchRes.ok).toBe(true)
    expect(patchRes.remainingPlaceholders).toEqual([])
    expect(patchRes.untouchedPartsVerified.verified).toBe(true)

    const verifyRes = (
      await rpcCall(
        'tools/call',
        {
          name: 'container_docx_patch',
          arguments: {
            projectId,
            mode: 'verify',
            originalPath: 'tpl.docx',
            outputPath: 'final/contract.docx',
          },
        },
        2,
      )
    ).result.structuredContent as DocxPatchResult

    expect(verifyRes.ok).toBe(true)
    expect(verifyRes.remainingPlaceholders).toEqual([])
  })
})
