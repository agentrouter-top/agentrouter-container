// Real Workspace & Tenant-Isolated Shared Vault Verification Harness for Track A + Track B.
// Verifies working/data/requirements.json ("0 漏指标"), data-linked compiled deliverables,
// and Vault assets/{data-schemas,styles,charts,modules}/<id>/SKILL.md discovery with symlink safety.
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync } from 'node:fs'
import path from 'node:path'
import { readMarkdownFilesFromDir } from './loader.ts'
import { scoreCandidate } from './scorers/composite.ts'
import type {
  BenchmarkScenario,
  CandidateBundle,
  CompositeScore,
  ScoreOptions,
} from './types.ts'

export interface RequirementLedgerRow {
  reqId: string
  sourceRef?: string
  mandatory?: boolean
  weight?: number
  ownerModule?: string
  status?: string
  evidenceRef?: string
}

export interface VaultAssetInventory {
  dataSchemas: string[]
  styles: string[]
  charts: string[]
  modules: string[]
  moduleSkills: string[]
  rejectedSymlinks: string[]
}

export interface TrackABVerificationReport {
  scenarioId: string
  ledgerFilePresent: boolean
  ledgerMandatoryTotal: number
  ledgerUnaddressedMandatoryIds: string[]
  dataSourceFiles: string[]
  vaultInventory: VaultAssetInventory
  mandatoryCoveragePct: number
  missedMandatoryCount: number
  crossModuleConsistencyPct: number
  assetReusePassed: boolean
  zeroMissedMandatoryIndicators: boolean
  fullCrossModuleConsistency: boolean
  compositeScore: CompositeScore
}

const VAULT_BUCKETS = ['data-schemas', 'styles', 'charts', 'modules'] as const

function isInsideRealRoot(rootReal: string, targetPath: string): boolean {
  try {
    const targetReal = realpathSync(targetPath)
    const rel = path.relative(rootReal, targetReal)
    return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))
  } catch {
    return false
  }
}

function collectSafeFiles(
  rootReal: string,
  dirPath: string,
  vaultBase: string,
  rejectedSymlinks: string[],
  out: string[],
): void {
  if (!existsSync(dirPath)) return
  const st = lstatSync(dirPath)
  if (st.isSymbolicLink() || !st.isDirectory() || !isInsideRealRoot(rootReal, dirPath)) {
    rejectedSymlinks.push(path.relative(vaultBase, dirPath).replace(/\\/g, '/'))
    return
  }
  for (const name of readdirSync(dirPath).sort((a, b) => a.localeCompare(b))) {
    const full = path.join(dirPath, name)
    const entryStat = lstatSync(full)
    const rel = path.relative(vaultBase, full).replace(/\\/g, '/')
    if (entryStat.isSymbolicLink() || !isInsideRealRoot(rootReal, full)) {
      rejectedSymlinks.push(rel)
      continue
    }
    if (entryStat.isDirectory()) {
      collectSafeFiles(rootReal, full, vaultBase, rejectedSymlinks, out)
    } else if (entryStat.isFile()) {
      out.push(rel)
    }
  }
}

export function verifyVaultAssetConventions(vaultRootDir: string): VaultAssetInventory {
  const inventory: VaultAssetInventory = {
    dataSchemas: [],
    styles: [],
    charts: [],
    modules: [],
    moduleSkills: [],
    rejectedSymlinks: [],
  }
  if (!existsSync(vaultRootDir)) return inventory
  const rootReal = realpathSync(vaultRootDir)
  const assetsDir = path.join(vaultRootDir, 'assets')
  if (!existsSync(assetsDir)) return inventory
  const assetsStat = lstatSync(assetsDir)
  if (assetsStat.isSymbolicLink() || !isInsideRealRoot(rootReal, assetsDir)) {
    inventory.rejectedSymlinks.push('assets')
    return inventory
  }

  for (const bucket of VAULT_BUCKETS) {
    const files: string[] = []
    collectSafeFiles(rootReal, path.join(assetsDir, bucket), vaultRootDir, inventory.rejectedSymlinks, files)
    if (bucket === 'data-schemas') inventory.dataSchemas.push(...files)
    else if (bucket === 'styles') inventory.styles.push(...files)
    else if (bucket === 'charts') inventory.charts.push(...files)
    else if (bucket === 'modules') {
      inventory.modules.push(...files)
      for (const f of files) {
        if (/^assets\/modules\/[^/]+\/SKILL\.md$/.test(f)) {
          inventory.moduleSkills.push(f)
        }
      }
    }
  }
  return inventory
}

export function verifyRequirementLedgerFile(ledgerPath: string): {
  present: boolean
  mandatoryTotal: number
  unaddressedMandatoryIds: string[]
} {
  if (!existsSync(ledgerPath)) {
    return { present: false, mandatoryTotal: 0, unaddressedMandatoryIds: [] }
  }
  const raw = JSON.parse(readFileSync(ledgerPath, 'utf8')) as
    | RequirementLedgerRow[]
    | { requirements?: RequirementLedgerRow[]; items?: RequirementLedgerRow[] }
  const rows: RequirementLedgerRow[] = Array.isArray(raw)
    ? raw
    : Array.isArray(raw.requirements)
      ? raw.requirements
      : Array.isArray(raw.items)
        ? raw.items
        : []

  const ADDRESSED_STATUSES = new Set(['addressed', 'verified', 'satisfied', 'compliant', 'done', 'closed'])
  let mandatoryTotal = 0
  const unaddressedMandatoryIds: string[] = []

  for (const row of rows) {
    if (!row.mandatory) continue
    mandatoryTotal += 1
    const statusOk = Boolean(row.status && ADDRESSED_STATUSES.has(row.status.trim().toLowerCase()))
    const hasEvidence = Boolean(row.evidenceRef && row.evidenceRef.trim().length > 0)
    if (!statusOk || !hasEvidence) {
      unaddressedMandatoryIds.push(row.reqId)
    }
  }

  return { present: true, mandatoryTotal, unaddressedMandatoryIds }
}

export async function verifyTrackABWorkspaceArtifacts(params: {
  workspaceDir: string
  vaultRootDir: string
  scenario: BenchmarkScenario
  methodId?: string
  methodName?: string
  scoreOptions?: ScoreOptions
}): Promise<TrackABVerificationReport> {
  const { workspaceDir, vaultRootDir, scenario } = params
  const dataDir = path.join(workspaceDir, 'working', 'data')
  const ledgerPath = path.join(dataDir, 'requirements.json')
  const deliverablesDir = path.join(workspaceDir, 'deliverables')

  const ledger = verifyRequirementLedgerFile(ledgerPath)
  const dataSourceFiles = existsSync(dataDir)
    ? readdirSync(dataDir)
        .filter((f) => /\.(?:json|csv|sqlite|db)$/i.test(f))
        .sort((a, b) => a.localeCompare(b))
    : []
  const vaultInventory = verifyVaultAssetConventions(vaultRootDir)
  const documents = existsSync(deliverablesDir) ? readMarkdownFilesFromDir(deliverablesDir) : []

  const bundle: CandidateBundle = {
    methodId: params.methodId ?? 'track-ab-pipeline',
    methodName: params.methodName ?? 'Track A+B Pipeline Candidate',
    scenarioId: scenario.id,
    documents,
  }
  const compositeScore = await scoreCandidate(scenario, bundle, params.scoreOptions)
  const rubricMetrics = compositeScore.dimensions.evaluator_rubric.metrics
  const factualMetrics = compositeScore.dimensions.factual_consistency.metrics

  const mandatoryCoveragePct = Number(rubricMetrics.mandatoryCoveragePct ?? 100)
  const missedMandatoryCount = Number(rubricMetrics.missedMandatoryCount ?? 0)
  const crossModuleConsistencyPct = Number(rubricMetrics.crossModuleConsistencyPct ?? 100)
  const assetReusePassed = Boolean(rubricMetrics.assetReusePassed ?? true)
  const tableArithmeticIssues = Number(factualMetrics.tableArithmeticIssues ?? 0)
  const numericMismatchCount = Number(factualMetrics.numericMismatchCount ?? 0)
  const staleLeakCount = Number(factualMetrics.staleLeakCount ?? 0)

  return {
    scenarioId: scenario.id,
    ledgerFilePresent: ledger.present,
    ledgerMandatoryTotal: ledger.mandatoryTotal,
    ledgerUnaddressedMandatoryIds: ledger.unaddressedMandatoryIds,
    dataSourceFiles,
    vaultInventory,
    mandatoryCoveragePct,
    missedMandatoryCount,
    crossModuleConsistencyPct,
    assetReusePassed,
    zeroMissedMandatoryIndicators:
      missedMandatoryCount === 0 && ledger.unaddressedMandatoryIds.length === 0,
    fullCrossModuleConsistency:
      crossModuleConsistencyPct === 100 &&
      tableArithmeticIssues === 0 &&
      numericMismatchCount === 0 &&
      staleLeakCount === 0,
    compositeScore,
  }
}
