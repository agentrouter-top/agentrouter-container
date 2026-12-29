import { execFileSync } from 'node:child_process'
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { describe, expect, it } from 'vitest'
import { DEFAULT_BENCH_ROOT, auditDatasetHygiene, loadScenarios } from '../src/loader.ts'
import { runBenchmark } from '../src/runner.ts'

function collectCodeFiles(dir: string): string[] {
  const out: string[] = []
  for (const entry of readdirSync(dir)) {
    if (entry === 'node_modules' || entry === 'datasets') continue
    const full = path.join(dir, entry)
    const st = statSync(full)
    if (st.isDirectory()) out.push(...collectCodeFiles(full))
    else if (/\.(?:ts|mjs)$/.test(entry)) out.push(full)
  }
  return out
}

describe('XuZhang Benchmark E2E Suite (8 scenarios x 3 methods)', () => {
  it('loads all 8 versioned v1 scenarios and passes strict zero-PII / zero-secret hygiene audit', () => {
    const scenarios = loadScenarios()
    expect(scenarios.length).toBe(8)
    expect(scenarios.map((s) => s.id)).toEqual([
      'S01-gov-bid-tech-proposal',
      'S02-park-feasibility-study',
      'S03-enterprise-digital-bp',
      'S04-chapter3-local-rework',
      'S05-three-source-conflict-align',
      'S06-legal-compliance-addendum',
      'S07-progressive-alignment-dispatch',
      'S08-buried-indicators-late-revision-asset-reuse',
    ])

    const hygieneIssues = auditDatasetHygiene()
    expect(hygieneIssues).toEqual([])
  })

  it('enforces strict separation: Method C > Method B > Method A on average and on EVERY scenario (with real OOXML)', async () => {
    const report = await runBenchmark({ skipOoxml: false })
    expect(report.ooxmlSkipped).toBe(false)
    expect(report.scenarios.length).toBe(8)
    expect(report.results.length).toBe(24)

    const aggById = new Map(report.methods.map((m) => [m.methodId, m]))
    const avgA = aggById.get('method-a-monolith')!.averageTotal
    const avgB = aggById.get('method-b-engineering')!.averageTotal
    const avgC = aggById.get('method-c-xuzhang-full')!.averageTotal

    expect(avgC).toBeGreaterThan(avgB + 10)
    expect(avgB).toBeGreaterThan(avgA + 20)
    expect(avgC).toBeGreaterThanOrEqual(90)
    expect(avgA).toBeLessThan(55)

    for (const sc of report.scenarios) {
      const a = report.results.find((r) => r.scenarioId === sc.id && r.methodId === 'method-a-monolith')!
      const b = report.results.find((r) => r.scenarioId === sc.id && r.methodId === 'method-b-engineering')!
      const c = report.results.find((r) => r.scenarioId === sc.id && r.methodId === 'method-c-xuzhang-full')!

      expect(c.totalScore, `${sc.id}: Method C must exceed Method B`).toBeGreaterThan(b.totalScore + 8)
      expect(b.totalScore, `${sc.id}: Method B must exceed Method A`).toBeGreaterThan(a.totalScore + 20)
      expect(c.dimensions.deliverable_ooxml.skipped).toBeFalsy()
      expect(c.dimensions.deliverable_ooxml.score).toBeGreaterThanOrEqual(14)
    }
  })

  it('supports pluggable --candidate-json and --candidate-dir CLI scoring & artifact output', () => {
    const tmpDir = mkdtempSync(path.join(os.tmpdir(), 'xuzhang-bench-cli-'))
    try {
      const candJsonPath = path.join(tmpDir, 'custom-candidates.json')
      const candPayload = {
        'S03-enterprise-digital-bp': [
          {
            label: 'custom-bp.md',
            content:
              '# 明致工业互联网 BP\n## 1. 单位经济\n本轮融资目标 0.38亿元，单客户获客成本CAC 18万元，客户生命周期价值LTV 96万元，毛利率 64%，客户留存率NRR 118%。\n## 2. 资金用途\n| 方向 | 金额（万元） |\n| --- | --- |\n| 研发 | 1800 |\n| 交付 | 2000 |\n| 合计 | 3800 |',
          },
        ],
      }
      writeFileSync(candJsonPath, JSON.stringify(candPayload), 'utf8')

      const outDir = path.join(tmpDir, 'out-json')
      const cliPath = path.join(DEFAULT_BENCH_ROOT, 'run-bench.mjs')
      const stdoutJson = execFileSync(
        process.execPath,
        [
          cliPath,
          '--candidate-json',
          candJsonPath,
          '--method-name',
          'Prompt-vNext',
          '--scenario',
          'S03-enterprise-digital-bp',
          '--out-dir',
          outDir,
          '--json',
        ],
        { encoding: 'utf8' },
      )
      const parsed = JSON.parse(stdoutJson) as {
        results: Array<{ methodName: string; scenarioId: string; totalScore: number }>
      }
      expect(parsed.results.length).toBe(1)
      expect(parsed.results[0]!.methodName).toBe('Prompt-vNext')
      expect(parsed.results[0]!.scenarioId).toBe('S03-enterprise-digital-bp')
      expect(parsed.results[0]!.totalScore).toBeGreaterThan(40)
      expect(existsSync(path.join(outDir, 'scorecard.json'))).toBe(true)
      expect(existsSync(path.join(outDir, 'report.md'))).toBe(true)

      // Also test --candidate-dir in flat single-scenario mode
      const flatDir = path.join(tmpDir, 'flat-cand')
      execFileSync('mkdir', ['-p', flatDir])
      writeFileSync(
        path.join(flatDir, '01-main.md'),
        '# 方案\n本轮融资目标 3800万元，毛利率 64%，NRR 118%，CAC 18万元，LTV 96万元。',
        'utf8',
      )
      const dirStdout = execFileSync(
        process.execPath,
        [
          cliPath,
          '--candidate-dir',
          flatDir,
          '--method-name',
          'BestOfN-Candidate',
          '--scenario',
          'S03-enterprise-digital-bp',
          '--skip-ooxml',
          '--json',
        ],
        { encoding: 'utf8' },
      )
      const dirParsed = JSON.parse(dirStdout) as { results: Array<{ methodName: string }> }
      expect(dirParsed.results.length).toBe(1)
      expect(dirParsed.results[0]!.methodName).toBe('BestOfN-Candidate')
    } finally {
      rmSync(tmpDir, { recursive: true, force: true })
    }
  })

  it('enforces strict < 420 line modular ceiling on every .ts and .mjs source file in evals/xuzhang-bench', () => {
    const files = collectCodeFiles(DEFAULT_BENCH_ROOT)
    expect(files.length).toBeGreaterThanOrEqual(15)
    for (const f of files) {
      const lineCount = readFileSync(f, 'utf8').split(/\r?\n/).length
      const rel = path.relative(DEFAULT_BENCH_ROOT, f)
      expect(lineCount, `${rel} has ${lineCount} lines (must be < 420)`).toBeLessThan(420)
    }
  })
})
