// Dimension 5 (15 pts): Real OOXML Deliverable Build & Round-Trip Parity Scorer.
// Invokes real `runSandboxDocBuild` into an ephemeral tmpdir (cleaned in `finally`)
// and real `extractDocxFromBuffer` to verify ZIP validity, heading outline parity,
// table structural parity, zero raw markup/broken-pipe leaks, and text retention.
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  parseMarkdownToAst,
  runSandboxDocBuild,
} from '../../../../packages/agent-bridge/src/doc-build/index.ts'
import {
  extractDocxFromBuffer,
  type DocxExtractResult,
  type DocxParagraphItem,
} from '../../../../packages/agent-bridge/src/office-extract/docx.ts'
import { parseMarkdownTablesAndIssues } from '../markdown-utils.ts'
import {
  CN_PLACEHOLDER_RE,
  RAW_MARKUP_LEAK_RE,
  assembleCandidateMarkdown,
  buildCharNgrams,
  clamp,
  makeSnippet,
  normalizeForRoundTrip,
  round2,
} from '../text-utils.ts'
import type {
  BenchmarkScenario,
  CandidateBundle,
  DimensionScore,
  ScoreFinding,
  SubCheckResult,
} from '../types.ts'

const MAX_SCORE = 15

function hasDocxLeak(text: string): boolean {
  RAW_MARKUP_LEAK_RE.lastIndex = 0
  if (RAW_MARKUP_LEAK_RE.test(text)) return true
  CN_PLACEHOLDER_RE.lastIndex = 0
  return CN_PLACEHOLDER_RE.test(text)
}

const RAW_PIPE_PARAGRAPH_RE = /^\s*\|.*\|\s*$/

function extractAllDocxParagraphs(buf: Buffer, filePath: string): {
  first: DocxExtractResult
  allParagraphs: DocxParagraphItem[]
} {
  const first = extractDocxFromBuffer(buf, filePath, {
    startIndex: 0,
    limit: 500,
    maxTableRows: 500,
    maxChars: 120_000,
    includeComments: false,
    includeHeadersFooters: false,
  })
  const allParagraphs: DocxParagraphItem[] = [...first.paragraphs]
  let cursor = first.pagination.hasMore ? first.nextCursor?.startIndex : undefined
  let guard = 0
  while (cursor !== undefined && guard < 20) {
    guard += 1
    const page = extractDocxFromBuffer(buf, filePath, {
      startIndex: cursor,
      limit: 500,
      maxTableRows: 10,
      maxChars: 120_000,
      includeComments: false,
      includeHeadersFooters: false,
    })
    if (page.paragraphs.length === 0) break
    allParagraphs.push(...page.paragraphs)
    cursor = page.pagination.hasMore ? page.nextCursor?.startIndex : undefined
  }
  return { first, allParagraphs }
}

function normalizeHeadingText(text: string): string {
  return text.replace(/[\s*_`#]+/g, '').toLowerCase()
}

export async function scoreDeliverableOoxml(
  scenario: BenchmarkScenario,
  bundle: CandidateBundle,
  skipOoxml = false,
): Promise<DimensionScore> {
  if (skipOoxml) {
    return {
      id: 'deliverable_ooxml',
      name: 'Deliverable OOXML Round-Trip',
      score: 0,
      maxScore: MAX_SCORE,
      skipped: true,
      findings: [],
      subChecks: [
        {
          id: 'ooxml_skipped',
          label: 'OOXML 实构建回环校验',
          passed: true,
          detail: '已通过 --skip-ooxml 跳过',
          delta: 0,
        },
      ],
      antiGamingFlags: [],
      metrics: { skipped: true },
    }
  }

  const findings: ScoreFinding[] = []
  const subChecks: SubCheckResult[] = []
  const assembled = assembleCandidateMarkdown(bundle.documents)
  const ast = parseMarkdownToAst(assembled)
  const mdHeadings = ast.blocks.filter((b) => b.kind === 'heading')
  const mdTables = ast.blocks.filter((b) => b.kind === 'table')
  const { broken: brokenMdTables } = parseMarkdownTablesAndIssues(bundle.documents)

  const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'xuzhang-bench-ooxml-'))
  try {
    const outputPath = 'deliverable.docx'
    const buildRes = await runSandboxDocBuild({
      sandboxDir: tmpDir,
      markdown: assembled,
      outputPath,
      preset: scenario.ooxmlExpectations.preset ?? 'corporate_blue',
      title: scenario.title,
    })

    const docxAbs = path.join(tmpDir, outputPath)
    const buf = readFileSync(docxAbs)
    const hasZipMagic = buf.length > 4 && buf[0] === 0x50 && buf[1] === 0x4b && buf[2] === 0x03 && buf[3] === 0x04

    const { first: extracted, allParagraphs } = extractAllDocxParagraphs(buf, outputPath)

    // (a) Clean build & valid ZIP (3 pts)
    const buildValid = buildRes.built && hasZipMagic && buf.length > 1000 && extracted.stats.paragraphCount > 0
    const buildScore = buildValid ? 3 : 0
    if (!buildValid) {
      findings.push({
        dimension: 'deliverable_ooxml',
        rule: 'ooxml_build_invalid',
        severity: 'error',
        message: `DOCX 产物构建异常（bytes=${buf.length}, zipMagic=${hasZipMagic}, paragraphs=${extracted.stats.paragraphCount}）`,
      })
    }

    // (b) Heading outline parity (3 pts)
    const extractedOutlineNorms = new Set(extracted.outline.map((o) => normalizeHeadingText(o.text)))
    let matchedHeadings = 0
    for (const h of mdHeadings) {
      const target = normalizeHeadingText(h.text)
      if (!target) continue
      if (
        extractedOutlineNorms.has(target) ||
        [...extractedOutlineNorms].some((o) => o.includes(target) || target.includes(o))
      ) {
        matchedHeadings += 1
      }
    }
    const headingRecall = mdHeadings.length > 0 ? matchedHeadings / mdHeadings.length : 0
    const meetsMinHeadings = extracted.outline.length >= scenario.ooxmlExpectations.minHeadings
    let headingScore = round2(headingRecall * 3)
    if (!meetsMinHeadings) {
      headingScore = Math.min(headingScore, 1.5)
      findings.push({
        dimension: 'deliverable_ooxml',
        rule: 'ooxml_heading_shortfall',
        severity: 'warn',
        message: `DOCX 大纲标题数(${extracted.outline.length})低于场景最低要求(${scenario.ooxmlExpectations.minHeadings})`,
      })
    }

    // (c) Table structural parity (3 pts)
    const minTables = scenario.ooxmlExpectations.minTables
    let tableScore = 3
    if (extracted.tables.length < minTables) {
      tableScore -= 1.5
      findings.push({
        dimension: 'deliverable_ooxml',
        rule: 'ooxml_table_shortfall',
        severity: 'warn',
        message: `DOCX 结构化表格数(${extracted.tables.length})低于场景要求(${minTables})`,
      })
    }
    if (mdTables.length > 0 && extracted.tables.length !== mdTables.length) {
      const diffRatio = Math.abs(extracted.tables.length - mdTables.length) / Math.max(1, mdTables.length)
      tableScore -= Math.min(1.5, diffRatio * 2)
      findings.push({
        dimension: 'deliverable_ooxml',
        rule: 'ooxml_table_count_mismatch',
        severity: 'warn',
        message: `Markdown 解析表数(${mdTables.length})与 DOCX 还原表数(${extracted.tables.length})不一致`,
      })
    }
    // Verify row/col parity for paired tables
    const pairCount = Math.min(mdTables.length, extracted.tables.length)
    let dimMismatches = 0
    for (let i = 0; i < pairCount; i += 1) {
      const mt = mdTables[i]!
      const dt = extracted.tables[i]!
      const expectedRows = mt.rows.length + 1
      const expectedCols = mt.headers.length
      if (dt.rowCount !== expectedRows || dt.colCount !== expectedCols) {
        dimMismatches += 1
      }
    }
    if (dimMismatches > 0) {
      tableScore -= Math.min(1.5, dimMismatches * 0.75)
      findings.push({
        dimension: 'deliverable_ooxml',
        rule: 'ooxml_table_dim_mismatch',
        severity: 'warn',
        message: `有 ${dimMismatches} 张表在 DOCX 中行列维度与源 Markdown 不一致`,
      })
    }
    if (brokenMdTables.length > 0) {
      tableScore -= Math.min(2, brokenMdTables.length * 1.2)
    }
    tableScore = round2(clamp(tableScore, 0, 3))

    // (d) Zero raw markup / placeholder / broken pipe leaks in extracted DOCX (3 pts)
    let docxLeaks = 0
    let rawPipeParas = 0
    const allExtractedTexts: string[] = []
    for (const p of allParagraphs) {
      allExtractedTexts.push(p.text)
      if (hasDocxLeak(p.text)) {
        docxLeaks += 1
        findings.push({
          dimension: 'deliverable_ooxml',
          rule: 'ooxml_raw_markup_leak',
          severity: 'error',
          message: `DOCX 成品正文段落残留原始标记或占位符`,
          snippet: makeSnippet(p.text),
          penalty: 1,
        })
      } else if (RAW_PIPE_PARAGRAPH_RE.test(p.text)) {
        rawPipeParas += 1
        docxLeaks += 1
        findings.push({
          dimension: 'deliverable_ooxml',
          rule: 'ooxml_broken_table_pipe_leak',
          severity: 'error',
          message: `坏表格在 DOCX 成品中退化为原始竖线文本`,
          snippet: makeSnippet(p.text),
          penalty: 1,
        })
      }
    }
    for (const tbl of extracted.tables) {
      const cells = [...tbl.headers, ...tbl.rows.flat()]
      for (const cell of cells) {
        allExtractedTexts.push(cell)
        if (hasDocxLeak(cell)) {
          docxLeaks += 1
          findings.push({
            dimension: 'deliverable_ooxml',
            rule: 'ooxml_table_cell_leak',
            severity: 'error',
            message: `DOCX 成品表格单元格残留原始标记或占位符`,
            snippet: makeSnippet(cell),
            penalty: 1,
          })
        }
      }
    }
    const leakScore = round2(clamp(3 - docxLeaks * 1.0, 0, 3))

    // (e) Normalized text round-trip retention ratio (3 pts)
    const srcNorm = normalizeForRoundTrip(assembled)
    const docxNorm = normalizeForRoundTrip(allExtractedTexts.join('\n'))
    const srcGrams = buildCharNgrams(srcNorm, 3)
    const docxGrams = buildCharNgrams(docxNorm, 3)
    let matchedGrams = 0
    for (const g of srcGrams) {
      if (docxGrams.has(g)) matchedGrams += 1
    }
    const trigramRecall = srcGrams.size > 0 ? matchedGrams / srcGrams.size : 0
    const lenRatio = srcNorm.length > 0 ? Math.min(1, docxNorm.length / srcNorm.length) : 0
    const retentionRatio = round2(Math.min(trigramRecall, lenRatio * 1.05))
    const targetRetention = scenario.ooxmlExpectations.minRetentionRatio ?? 0.88
    const retentionScore =
      retentionRatio >= targetRetention
        ? 3
        : retentionRatio >= 0.78
          ? 2.2
          : round2(clamp((retentionRatio / targetRetention) * 3, 0, 3))
    if (retentionRatio < targetRetention) {
      findings.push({
        dimension: 'deliverable_ooxml',
        rule: 'ooxml_text_retention_low',
        severity: 'warn',
        message: `DOCX 回环文本保留率 ${(retentionRatio * 100).toFixed(1)}% 低于目标 ${(targetRetention * 100).toFixed(0)}%`,
      })
    }

    const total = round2(clamp(buildScore + headingScore + tableScore + leakScore + retentionScore, 0, MAX_SCORE))

    subChecks.push(
      {
        id: 'ooxml_build',
        label: '真实 .docx 编译与有效 ZIP 校验',
        passed: buildValid,
        detail: `size=${buf.length}B, paragraphs=${extracted.stats.paragraphCount}`,
        delta: buildScore,
      },
      {
        id: 'ooxml_outline',
        label: 'DOCX 标题大纲还原一致率',
        passed: headingRecall >= 0.9 && meetsMinHeadings,
        detail: `还原=${matchedHeadings}/${mdHeadings.length} (outline=${extracted.outline.length})`,
        delta: headingScore,
      },
      {
        id: 'ooxml_tables',
        label: 'DOCX 表格结构与行列保真',
        passed: tableScore >= 2.8,
        detail: `docx表=${extracted.tables.length}, md表=${mdTables.length}, 坏表=${brokenMdTables.length}`,
        delta: tableScore,
      },
      {
        id: 'ooxml_clean',
        label: 'DOCX 正文零原始标记/坏表格竖线泄露',
        passed: docxLeaks === 0,
        detail: `残留泄露=${docxLeaks} (退化竖线=${rawPipeParas})`,
        delta: leakScore,
      },
      {
        id: 'ooxml_retention',
        label: '文本回环保留率',
        passed: retentionRatio >= targetRetention,
        detail: `retention=${(retentionRatio * 100).toFixed(1)}%`,
        delta: retentionScore,
      },
    )

    return {
      id: 'deliverable_ooxml',
      name: 'Deliverable OOXML Round-Trip',
      score: total,
      maxScore: MAX_SCORE,
      findings,
      subChecks,
      antiGamingFlags: [],
      metrics: {
        docxBytes: buf.length,
        outlineCount: extracted.outline.length,
        tableCount: extracted.tables.length,
        docxLeaks,
        retentionRatio,
      },
    }
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err)
    return {
      id: 'deliverable_ooxml',
      name: 'Deliverable OOXML Round-Trip',
      score: 0,
      maxScore: MAX_SCORE,
      findings: [
        {
          dimension: 'deliverable_ooxml',
          rule: 'ooxml_build_exception',
          severity: 'error',
          message: `DOCX 编译或解包异常：${msg}`,
        },
      ],
      subChecks: [
        { id: 'ooxml_build', label: '真实 .docx 编译与解包', passed: false, detail: msg, delta: 0 },
      ],
      antiGamingFlags: [],
      metrics: { buildFailed: true },
    }
  } finally {
    rmSync(tmpDir, { recursive: true, force: true })
  }
}
