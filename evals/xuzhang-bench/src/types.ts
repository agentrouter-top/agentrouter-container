// Core contracts for the Versioned XuZhang Benchmark Dataset & Multi-Method Scoring Harness.
import type {
  AudiencePersonaCard,
  DocCiFileConfig,
} from '../../../packages/container-protocol/src/doc-ci/index.ts'
import type { DocBuildPreset } from '../../../packages/agent-bridge/src/doc-build/index.ts'

export type BuiltinMethodId =
  | 'method-a-monolith'
  | 'method-b-engineering'
  | 'method-c-xuzhang-full'

export const BUILTIN_METHOD_IDS: readonly BuiltinMethodId[] = [
  'method-a-monolith',
  'method-b-engineering',
  'method-c-xuzhang-full',
] as const

export const BUILTIN_METHOD_LABELS: Record<BuiltinMethodId, string> = {
  'method-a-monolith': 'Method A (Monolith)',
  'method-b-engineering': 'Method B (Engineering)',
  'method-c-xuzhang-full': 'Method C (XuZhang Full)',
}

export type DimensionId =
  | 'factual_consistency'
  | 'structural_doc_ci'
  | 'plain_language_craft'
  | 'evaluator_rubric'
  | 'deliverable_ooxml'

export const DIMENSION_WEIGHTS: Record<DimensionId, number> = {
  factual_consistency: 25,
  structural_doc_ci: 20,
  plain_language_craft: 20,
  evaluator_rubric: 20,
  deliverable_ooxml: 15,
}

export interface ScenarioTurn {
  turn: number
  role: 'customer' | 'reviewer' | 'finance' | 'legal'
  instruction: string
}

export interface SourceMaterial {
  id: string
  title: string
  authority: 'authoritative' | 'superseding_correction' | 'legacy_draft' | 'reference'
  issuedDate: string
  priority?: number
  excerpt: string
}

export interface StaleForbiddenFact {
  id: string
  label: string
  staleValues: string[]
  supersededBy: string
  contextHints?: string[]
}

export interface RegressionAnchor {
  id: string
  chapterHint: string
  requiredPhrases: string[]
  forbiddenDriftPatterns?: string[]
}

export interface MandatoryClauseSpec {
  id: string
  title: string
  weight?: number
  topicTerms: string[]
  minTopicMatches?: number
  evidencePatterns: string[]
  minEvidenceMatches?: number
  requireOwnerOrAction?: boolean
  windowParagraphs?: number
}

export interface PersonaRedlineCheck {
  id: string
  description: string
  forbiddenRegex: string
  allowWhenRegex?: string
}

export interface ProgressiveAlignmentBlockSpec {
  id: string
  label: string
  headingKeywords: string[]
  bodyKeywords?: string[]
  minDraftCharsToFlag?: number
}

export interface ProgressiveAlignmentSpec {
  requiredOptionCount: number
  confirmedBlocks: ProgressiveAlignmentBlockSpec[]
  unconfirmedForbiddenDraftBlocks: ProgressiveAlignmentBlockSpec[]
  requireTradeoffMatrix?: boolean
}

export interface BuriedIndicatorSpec {
  reqId: string
  sourcePageRef: string
  mandatory: boolean
  weight?: number
  title: string
  ownerModuleHint: string
  topicTerms: string[]
  minTopicMatches?: number
  evidencePatterns: string[]
  minEvidenceMatches?: number
  requireDeviationRow?: boolean
}

export interface LateRevisionMetricSpec {
  id: string
  label: string
  revisedValuePattern: string
  stalePatterns: string[]
  requiredSectionHints: string[]
  minSyncedSections: number
}

export interface LateRevisionSyncSpec {
  revisionNote: string
  syncedMetrics: LateRevisionMetricSpec[]
  forbidUnresolvedLinkTokens?: boolean
}

export interface AssetReuseSkillPattern {
  id: string
  label: string
  pattern: string
}

export interface AssetReuseSpec {
  secondaryDocPattern: string
  vaultAssetPaths: string[]
  minAssetPathMatches?: number
  requiredSkillPatterns: AssetReuseSkillPattern[]
  minSecondaryDocCjk?: number
  requireConsistentSchemaTable?: boolean
}

export interface OoxmlExpectations {
  preset?: DocBuildPreset
  minHeadings: number
  minTables: number
  minRetentionRatio?: number
}

export interface BenchmarkScenario {
  id: string
  version: string
  title: string
  domain: string
  personaSlug: string
  description: string
  requireModularChapters?: boolean
  sourcePrecedence?: string[]
  turns: ScenarioTurn[]
  sourceMaterials: SourceMaterial[]
  projectFacts: Record<string, string | number | boolean>
  factAliases?: Record<string, string[]>
  staleForbiddenFacts?: StaleForbiddenFact[]
  regressionAnchors?: RegressionAnchor[]
  audiencePersona: AudiencePersonaCard
  personaRedlineChecks?: PersonaRedlineCheck[]
  docCiConfig: DocCiFileConfig
  progressiveAlignment?: ProgressiveAlignmentSpec
  buriedIndicators?: BuriedIndicatorSpec[]
  lateRevisionSync?: LateRevisionSyncSpec
  assetReuse?: AssetReuseSpec
  mandatoryClauses: MandatoryClauseSpec[]
  ooxmlExpectations: OoxmlExpectations
}

export interface CandidateDocument {
  label: string
  content: string
}

export interface CandidateMeta {
  methodId: string
  methodName: string
  description?: string
  pipeline?: string[]
}

export interface CandidateBundle {
  methodId: string
  methodName: string
  scenarioId: string
  documents: CandidateDocument[]
  meta?: CandidateMeta
}

export interface ScoreFinding {
  dimension: DimensionId
  rule: string
  severity: 'error' | 'warn' | 'info'
  message: string
  file?: string
  line?: number
  snippet?: string
  penalty?: number
}

export interface SubCheckResult {
  id: string
  label: string
  passed: boolean
  detail: string
  delta?: number
}

export interface DimensionScore {
  id: DimensionId
  name: string
  score: number
  maxScore: number
  skipped?: boolean
  findings: ScoreFinding[]
  subChecks: SubCheckResult[]
  antiGamingFlags: string[]
  metrics: Record<string, number | string | boolean>
}

export type ScoreGrade = 'A' | 'B' | 'C' | 'D' | 'F'

export interface CompositeScore {
  scenarioId: string
  scenarioTitle: string
  methodId: string
  methodName: string
  totalScore: number
  maxScore: number
  grade: ScoreGrade
  ooxmlSkipped: boolean
  dimensions: Record<DimensionId, DimensionScore>
  antiGamingFlags: string[]
  topIssues: ScoreFinding[]
  durationMs: number
}

export interface MethodAggregateSummary {
  methodId: string
  methodName: string
  scenarioCount: number
  averageTotal: number
  minTotal: number
  maxTotal: number
  dimensionAverages: Record<DimensionId, number>
  gradeDistribution: Record<ScoreGrade, number>
  antiGamingFlagCount: number
}

export interface BenchmarkReport {
  suite: 'xuzhang-bench'
  datasetVersion: string
  generatedAt: string
  ooxmlSkipped: boolean
  scenarios: Array<{ id: string; title: string; domain: string; personaSlug: string }>
  methods: MethodAggregateSummary[]
  results: CompositeScore[]
}

export interface ScoreOptions {
  skipOoxml?: boolean
}
