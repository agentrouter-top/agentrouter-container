// Reproducible Multi-Method & Pluggable Candidate Benchmark Runner.
import {
  DEFAULT_DATASET_DIR,
  loadBuiltinCandidate,
  loadCustomCandidatesFromDir,
  loadCustomCandidatesFromJson,
  loadScenarios,
} from './loader.ts'
import { scoreCandidate } from './scorers/composite.ts'
import { round2 } from './text-utils.ts'
import {
  BUILTIN_METHOD_IDS,
  type BenchmarkReport,
  type BenchmarkScenario,
  type BuiltinMethodId,
  type CandidateBundle,
  type CompositeScore,
  type DimensionId,
  type MethodAggregateSummary,
  type ScoreGrade,
} from './types.ts'

export interface RunBenchmarkOptions {
  datasetDir?: string
  scenarioId?: string
  methods?: readonly BuiltinMethodId[]
  customCandidateDir?: string
  customCandidateJson?: string
  customMethodName?: string
  includeBuiltinsWithCustom?: boolean
  skipOoxml?: boolean
}

const ALL_DIMS: readonly DimensionId[] = [
  'factual_consistency',
  'structural_doc_ci',
  'plain_language_craft',
  'evaluator_rubric',
  'deliverable_ooxml',
] as const

export function summarizeByMethod(results: readonly CompositeScore[]): MethodAggregateSummary[] {
  const byMethod = new Map<string, CompositeScore[]>()
  for (const r of results) {
    const list = byMethod.get(r.methodId) ?? []
    list.push(r)
    byMethod.set(r.methodId, list)
  }

  const summaries: MethodAggregateSummary[] = []
  for (const [methodId, rows] of byMethod) {
    const totals = rows.map((r) => r.totalScore)
    const grades: Record<ScoreGrade, number> = { A: 0, B: 0, C: 0, D: 0, F: 0 }
    for (const r of rows) grades[r.grade] += 1

    const dimAvgs = {} as Record<DimensionId, number>
    for (const dim of ALL_DIMS) {
      const avg = rows.reduce((s, r) => s + r.dimensions[dim].score, 0) / Math.max(1, rows.length)
      dimAvgs[dim] = round2(avg)
    }

    summaries.push({
      methodId,
      methodName: rows[0]!.methodName,
      scenarioCount: rows.length,
      averageTotal: round2(totals.reduce((a, b) => a + b, 0) / Math.max(1, totals.length)),
      minTotal: round2(Math.min(...totals)),
      maxTotal: round2(Math.max(...totals)),
      dimensionAverages: dimAvgs,
      gradeDistribution: grades,
      antiGamingFlagCount: rows.reduce((s, r) => s + r.antiGamingFlags.length, 0),
    })
  }
  return summaries
}

export async function runBenchmark(options: RunBenchmarkOptions = {}): Promise<BenchmarkReport> {
  const datasetDir = options.datasetDir ?? DEFAULT_DATASET_DIR
  const scenarios: BenchmarkScenario[] = loadScenarios(datasetDir, options.scenarioId)
  const skipOoxml = Boolean(options.skipOoxml)
  const bundles: CandidateBundle[] = []

  const hasCustom = Boolean(options.customCandidateDir || options.customCandidateJson)
  const shouldIncludeBuiltins = !hasCustom || Boolean(options.includeBuiltinsWithCustom)

  if (shouldIncludeBuiltins) {
    const methods = options.methods && options.methods.length > 0 ? options.methods : BUILTIN_METHOD_IDS
    for (const scenario of scenarios) {
      for (const methodId of methods) {
        bundles.push(loadBuiltinCandidate(scenario.id, methodId, datasetDir))
      }
    }
  }

  if (options.customCandidateDir) {
    const methodName = options.customMethodName?.trim() || 'Custom Candidate'
    bundles.push(...loadCustomCandidatesFromDir(options.customCandidateDir, methodName, scenarios))
  }

  if (options.customCandidateJson) {
    const methodName = options.customMethodName?.trim() || 'Custom Candidate'
    bundles.push(...loadCustomCandidatesFromJson(options.customCandidateJson, methodName, scenarios))
  }

  const scenarioById = new Map(scenarios.map((s) => [s.id, s]))
  const results: CompositeScore[] = []
  for (const bundle of bundles) {
    const scenario = scenarioById.get(bundle.scenarioId)
    if (!scenario) continue
    results.push(await scoreCandidate(scenario, bundle, { skipOoxml }))
  }

  return {
    suite: 'xuzhang-bench',
    datasetVersion: scenarios[0]?.version ?? 'v1',
    generatedAt: new Date().toISOString(),
    ooxmlSkipped: skipOoxml,
    scenarios: scenarios.map((s) => ({
      id: s.id,
      title: s.title,
      domain: s.domain,
      personaSlug: s.personaSlug,
    })),
    methods: summarizeByMethod(results),
    results,
  }
}
