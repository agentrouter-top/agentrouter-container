// Composite 100-pt Aggregator (25 + 20 + 20 + 20 + 15) with transparent anti-gaming integrity cap.
import { clamp, round2 } from '../text-utils.ts'
import type {
  BenchmarkScenario,
  CandidateBundle,
  CompositeScore,
  DimensionId,
  DimensionScore,
  ScoreFinding,
  ScoreGrade,
  ScoreOptions,
} from '../types.ts'
import { scoreDeliverableOoxml } from './deliverable-ooxml.ts'
import { scoreEvaluatorRubric } from './evaluator-rubric.ts'
import { scoreFactualConsistency } from './factual-consistency.ts'
import { scorePlainLanguageCraft } from './plain-language-craft.ts'
import { scoreStructuralDocCi } from './structural-doc-ci.ts'

const SEVERE_GAMING_PREFIXES = [
  'keyword_dump_stuffing',
  'canned_metric_template_spam',
  'table_only_goodhart_shell',
  'keyword_density_spike',
  'clause_packing_in_single_block',
  'blind_rush_autopilot',
  'superficial_asset_reuse_stuffing',
  'unresolved_data_link_token',
] as const

export function assignGrade(scoreOn100: number): ScoreGrade {
  if (scoreOn100 >= 90) return 'A'
  if (scoreOn100 >= 80) return 'B'
  if (scoreOn100 >= 70) return 'C'
  if (scoreOn100 >= 60) return 'D'
  return 'F'
}

export async function scoreCandidate(
  scenario: BenchmarkScenario,
  bundle: CandidateBundle,
  options: ScoreOptions = {},
): Promise<CompositeScore> {
  const startedAt = Date.now()
  const skipOoxml = Boolean(options.skipOoxml)

  const factual = scoreFactualConsistency(scenario, bundle)
  const structural = scoreStructuralDocCi(scenario, bundle)
  const craft = scorePlainLanguageCraft(scenario, bundle)
  const rubric = scoreEvaluatorRubric(scenario, bundle)
  const ooxml = await scoreDeliverableOoxml(scenario, bundle, skipOoxml)

  const dimensions: Record<DimensionId, DimensionScore> = {
    factual_consistency: factual,
    structural_doc_ci: structural,
    plain_language_craft: craft,
    evaluator_rubric: rubric,
    deliverable_ooxml: ooxml,
  }

  const activeDims = Object.values(dimensions).filter((d) => !d.skipped)
  const rawSum = activeDims.reduce((acc, d) => acc + d.score, 0)
  const activeMax = activeDims.reduce((acc, d) => acc + d.maxScore, 0)
  let totalScore = skipOoxml
    ? round2(clamp((rawSum / Math.max(1, activeMax)) * 100, 0, 100))
    : round2(clamp(rawSum, 0, 100))

  const antiGamingFlags = [
    ...new Set(Object.values(dimensions).flatMap((d) => d.antiGamingFlags)),
  ]

  const severeCategories = new Set<string>()
  for (const flag of antiGamingFlags) {
    const matched = SEVERE_GAMING_PREFIXES.find((p) => flag === p || flag.startsWith(`${p}(`))
    if (matched) severeCategories.add(matched)
  }
  if (severeCategories.size > 0) {
    const integrityPenalty = Math.min(28, severeCategories.size * 12)
    totalScore = round2(clamp(Math.min(68, totalScore - integrityPenalty), 0, 100))
  }
  if (antiGamingFlags.some((f) => f.startsWith('missed_mandatory_indicator'))) {
    totalScore = round2(clamp(Math.min(78, totalScore), 0, 100))
  }

  const allFindings: ScoreFinding[] = Object.values(dimensions).flatMap((d) => d.findings)
  const sevRank: Record<ScoreFinding['severity'], number> = { error: 0, warn: 1, info: 2 }
  const topIssues = [...allFindings]
    .sort((a, b) => {
      const sd = sevRank[a.severity] - sevRank[b.severity]
      if (sd !== 0) return sd
      return (b.penalty ?? 0) - (a.penalty ?? 0)
    })
    .slice(0, 8)

  return {
    scenarioId: scenario.id,
    scenarioTitle: scenario.title,
    methodId: bundle.methodId,
    methodName: bundle.methodName,
    totalScore,
    maxScore: 100,
    grade: assignGrade(totalScore),
    ooxmlSkipped: skipOoxml,
    dimensions,
    antiGamingFlags,
    topIssues,
    durationMs: Date.now() - startedAt,
  }
}
