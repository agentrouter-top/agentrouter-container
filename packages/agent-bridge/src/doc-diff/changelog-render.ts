// Ready-to-Post Chinese 《修订对照表》 Markdown Renderer (`changelog-render.ts`).
// Produces a clean, concise executive summary table covering:
//   (a) 变更概览
//   (b) 关键数值 / 金额 / 日期变更高亮表
//   (c) 章节 / 表格 / 单元格修订对照表
import type { MarkdownSectionDiff, MarkdownTableCellDiff } from './markdown-diff.ts'
import type { NumericDelta, NumericDeltaKind } from './numeric-deltas.ts'
import type { XlsxCellDiff } from './ooxml-diff.ts'

export interface ChangelogRenderInput {
  format: 'markdown' | 'docx' | 'xlsx'
  beforePath: string
  afterPath: string
  generatedAt: string
  sectionsAdded: readonly MarkdownSectionDiff[]
  sectionsRemoved: readonly MarkdownSectionDiff[]
  sectionsModified: readonly MarkdownSectionDiff[]
  tableCellDiffs: readonly MarkdownTableCellDiff[]
  totalTableCellDiffs: number
  sheetsAdded: readonly string[]
  sheetsRemoved: readonly string[]
  cellDiffs: readonly XlsxCellDiff[]
  totalCellDiffs: number
  numericDeltas: readonly NumericDelta[]
}

const KIND_LABELS: Record<NumericDeltaKind, string> = {
  currency: '金额',
  percent: '比例/SLA',
  date: '日期',
  duration: '周期/时效',
  number: '数量/规模',
}

function escapeCell(raw: string, maxLen = 100): string {
  const compact = raw.replace(/\r?\n/g, ' ↵ ').replace(/\|/g, '\\|').trim()
  if (!compact) return '—'
  return compact.length <= maxLen ? compact : `${compact.slice(0, maxLen - 1)}…`
}

export function renderChangelogMarkdown(input: ChangelogRenderInput): string {
  const lines: string[] = [
    '# 修订对照表',
    '',
    `- **对比前版本**：\`${input.beforePath}\``,
    `- **对比后版本**：\`${input.afterPath}\``,
    `- **文档格式**：\`${input.format}\``,
    `- **生成时间**：${input.generatedAt}`,
    '',
    '## 一、变更概览',
    '',
  ]

  if (input.format === 'xlsx') {
    lines.push(
      '| 维度 | 统计 |',
      '| --- | --- |',
      `| 新增工作表 | ${input.sheetsAdded.length}（${input.sheetsAdded.length > 0 ? input.sheetsAdded.join('、') : '无'}） |`,
      `| 删除工作表 | ${input.sheetsRemoved.length}（${input.sheetsRemoved.length > 0 ? input.sheetsRemoved.join('、') : '无'}） |`,
      `| 变动单元格总数 | ${input.totalCellDiffs} |`,
      `| 关键数值/金额/日期变动 | ${input.numericDeltas.length} |`,
      '',
    )
  } else {
    lines.push(
      '| 维度 | 统计 |',
      '| --- | --- |',
      `| 新增章节 | ${input.sectionsAdded.length} |`,
      `| 删除章节 | ${input.sectionsRemoved.length} |`,
      `| 修改章节 | ${input.sectionsModified.length} |`,
      `| 表格单元格变动 | ${input.totalTableCellDiffs} |`,
      `| 关键数值/金额/日期变动 | ${input.numericDeltas.length} |`,
      '',
    )
  }

  lines.push('## 二、关键数值 / 金额 / 日期变更高亮表', '')
  if (input.numericDeltas.length === 0) {
    lines.push('_未检测到关键金额、比例、日期或周期数值变动。_', '')
  } else {
    lines.push(
      '| 位置 | 指标 / 上下文 | 类别 | 变更前 | 变更后 |',
      '| --- | --- | --- | --- | --- |',
    )
    for (const d of input.numericDeltas.slice(0, 60)) {
      lines.push(
        `| ${escapeCell(d.location, 72)} | ${escapeCell(d.contextLabel, 40)} | ${KIND_LABELS[d.kind]} | ${escapeCell(d.before ?? '（新增）', 40)} | ${escapeCell(d.after ?? '（删除）', 40)} |`,
      )
    }
    if (input.numericDeltas.length > 60) {
      lines.push('', `_其余 ${input.numericDeltas.length - 60} 条数值变动已省略，详见完整 JSON 输出。_`)
    }
    lines.push('')
  }

  if (input.format === 'xlsx') {
    lines.push('## 三、工作表与单元格修订对照表', '')
    if (input.cellDiffs.length === 0 && input.sheetsAdded.length === 0 && input.sheetsRemoved.length === 0) {
      lines.push('_无工作表或单元格差异。_', '')
    } else if (input.cellDiffs.length > 0) {
      lines.push(
        '| 工作表 | 单元格 | 变更前 | 变更后 | 公式变更 |',
        '| --- | --- | --- | --- | --- |',
      )
      for (const c of input.cellDiffs) {
        const formulaNote =
          c.beforeFormula !== c.afterFormula
            ? `${c.beforeFormula ? `=${c.beforeFormula}` : '—'} → ${c.afterFormula ? `=${c.afterFormula}` : '—'}`
            : '—'
        lines.push(
          `| ${escapeCell(c.sheet, 40)} | \`${c.cellRef}\` | ${escapeCell(c.beforeValue, 60)} | ${escapeCell(c.afterValue, 60)} | ${escapeCell(formulaNote, 60)} |`,
        )
      }
      if (input.totalCellDiffs > input.cellDiffs.length) {
        lines.push(
          '',
          `_已展示前 ${input.cellDiffs.length} 条单元格差异，共 ${input.totalCellDiffs} 处变动。_`,
        )
      }
      lines.push('')
    }
  } else {
    lines.push('## 三、章节与表格修订对照表', '')
    const allSections = [
      ...input.sectionsAdded,
      ...input.sectionsRemoved,
      ...input.sectionsModified,
    ]
    if (allSections.length === 0 && input.tableCellDiffs.length === 0) {
      lines.push('_无章节或表格实质差异。_', '')
    } else {
      if (allSections.length > 0) {
        lines.push('| 章节路径 | 变更类型 | 修订摘要 |', '| --- | --- | --- |')
        for (const s of allSections) {
          const badge = s.status === 'added' ? '新增' : s.status === 'removed' ? '删除' : '修改'
          lines.push(`| ${escapeCell(s.headingPath, 80)} | ${badge} | ${escapeCell(s.summary, 100)} |`)
        }
        lines.push('')
      }
      if (input.tableCellDiffs.length > 0) {
        lines.push('### 表格单元格变更明细', '')
        lines.push('| 位置 | 变更前 | 变更后 |', '| --- | --- | --- |')
        for (const tc of input.tableCellDiffs) {
          const meta = [tc.rowLabel, tc.header].filter(Boolean).join('·')
          const loc = `${tc.sectionPath} / Table #${tc.tableIndex} [${tc.row},${tc.col}]${meta ? ` (${meta})` : ''}`
          lines.push(`| ${escapeCell(loc, 80)} | ${escapeCell(tc.before, 60)} | ${escapeCell(tc.after, 60)} |`)
        }
        if (input.totalTableCellDiffs > input.tableCellDiffs.length) {
          lines.push(
            '',
            `_已展示前 ${input.tableCellDiffs.length} 条表格单元格差异，共 ${input.totalTableCellDiffs} 处变动。_`,
          )
        }
        lines.push('')
      }
    }
  }

  return `${lines.join('\n').trimEnd()}\n`
}
