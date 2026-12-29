// Markdown & JSON scorecard formatters for CLI output and artifact persistence.
import { mkdirSync, writeFileSync } from 'node:fs'
import path from 'node:path'
import type { BenchmarkReport, CompositeScore } from './types.ts'

function fmt(n: number): string {
  return n.toFixed(1)
}

export function renderMarkdownReport(report: BenchmarkReport): string {
  const lines: string[] = []
  lines.push(`# XuZhang Benchmark Scorecard (${report.datasetVersion})`)
  lines.push('')
  lines.push(
    `- **Generated**: ${report.generatedAt} | **Scenarios**: ${report.scenarios.length} | **OOXML Round-Trip**: ${report.ooxmlSkipped ? 'SKIPPED' : 'ENABLED'}`,
  )
  lines.push('')

  lines.push('## Method Aggregate Summary (100-pt Rubric)')
  lines.push('')
  lines.push(
    '| Method | Avg Total | Min / Max | Factual (25) | Struct/CI (20) | Craft (20) | Rubric (20) | OOXML (15) | Grades | Flags |',
  )
  lines.push('| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :---: |')
  for (const m of report.methods) {
    const d = m.dimensionAverages
    const grades = (['A', 'B', 'C', 'D', 'F'] as const)
      .filter((g) => m.gradeDistribution[g] > 0)
      .map((g) => `${g}:${m.gradeDistribution[g]}`)
      .join(' ')
    lines.push(
      `| **${m.methodName}** | **${fmt(m.averageTotal)}** | ${fmt(m.minTotal)} / ${fmt(m.maxTotal)} | ${fmt(d.factual_consistency)} | ${fmt(d.structural_doc_ci)} | ${fmt(d.plain_language_craft)} | ${fmt(d.evaluator_rubric)} | ${report.ooxmlSkipped ? '—' : fmt(d.deliverable_ooxml)} | ${grades} | ${m.antiGamingFlagCount} |`,
    )
  }
  lines.push('')

  lines.push('## Per-Scenario Breakdown')
  lines.push('')
  const methodIds = report.methods.map((m) => m.methodId)
  const methodHeaders = report.methods.map((m) => m.methodName)
  lines.push(`| Scenario | Domain | ${methodHeaders.join(' | ')} |`)
  lines.push(`| :--- | :--- | ${methodHeaders.map(() => ':---:').join(' | ')} |`)

  const resultMap = new Map<string, CompositeScore>()
  for (const r of report.results) resultMap.set(`${r.scenarioId}::${r.methodId}`, r)

  for (const sc of report.scenarios) {
    const cells = methodIds.map((mid) => {
      const r = resultMap.get(`${sc.id}::${mid}`)
      return r ? `**${fmt(r.totalScore)}** (${r.grade})` : '—'
    })
    lines.push(`| \`${sc.id}\` ${sc.title} | ${sc.domain} | ${cells.join(' | ')} |`)
  }
  lines.push('')

  lines.push('## Detailed Dimension Matrix & Top Diagnostics')
  lines.push('')
  for (const sc of report.scenarios) {
    lines.push(`### ${sc.id} — ${sc.title}`)
    lines.push('')
    lines.push('| Method | Total | Grade | Factual(25) | Struct(20) | Craft(20) | Rubric(20) | OOXML(15) | Top Finding |')
    lines.push('| :--- | :---: | :---: | :---: | :---: | :---: | :---: | :---: | :--- |')
    for (const mid of methodIds) {
      const r = resultMap.get(`${sc.id}::${mid}`)
      if (!r) continue
      const top = r.topIssues[0]
        ? `${r.topIssues[0].rule}: ${r.topIssues[0].message.replace(/\|/g, '/').slice(0, 72)}`
        : 'Clean (0 errors)'
      const dims = r.dimensions
      lines.push(
        `| ${r.methodName} | **${fmt(r.totalScore)}** | ${r.grade} | ${fmt(dims.factual_consistency.score)} | ${fmt(dims.structural_doc_ci.score)} | ${fmt(dims.plain_language_craft.score)} | ${fmt(dims.evaluator_rubric.score)} | ${report.ooxmlSkipped ? '—' : fmt(dims.deliverable_ooxml.score)} | ${top} |`,
      )
    }
    lines.push('')
  }

  return lines.join('\n')
}

export function writeReportArtifacts(outDir: string, report: BenchmarkReport): {
  jsonPath: string
  mdPath: string
} {
  const absOut = path.resolve(outDir)
  mkdirSync(absOut, { recursive: true })
  const jsonPath = path.join(absOut, 'scorecard.json')
  const mdPath = path.join(absOut, 'report.md')
  writeFileSync(jsonPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8')
  writeFileSync(mdPath, `${renderMarkdownReport(report)}\n`, 'utf8')
  return { jsonPath, mdPath }
}
