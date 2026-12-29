// Dataset & candidate loader with strict schema validation and zero-PII/zero-secret hygiene checks.
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  AudiencePersonaCardSchema,
  DocCiFileConfigSchema,
} from '../../../packages/container-protocol/src/doc-ci/index.ts'
import {
  PERSONA_SLUG_REGEX,
  containsPiiOrHostPath,
  containsSecretMaterial,
} from '../../../packages/container-protocol/src/personas.ts'
import {
  BUILTIN_METHOD_IDS,
  BUILTIN_METHOD_LABELS,
  type BenchmarkScenario,
  type BuiltinMethodId,
  type CandidateBundle,
  type CandidateDocument,
  type CandidateMeta,
} from './types.ts'

const MODULE_DIR = path.dirname(fileURLToPath(import.meta.url))
export const DEFAULT_BENCH_ROOT = path.resolve(MODULE_DIR, '..')
export const DEFAULT_DATASET_DIR = path.join(DEFAULT_BENCH_ROOT, 'datasets', 'v1')

function readJsonFile<T>(filePath: string): T {
  return JSON.parse(readFileSync(filePath, 'utf8')) as T
}

export function validateScenario(raw: BenchmarkScenario, sourcePath: string): BenchmarkScenario {
  if (!raw.id || !raw.title || !raw.version) {
    throw new Error(`Invalid scenario metadata in ${sourcePath}: missing id/title/version`)
  }
  if (!PERSONA_SLUG_REGEX.test(raw.personaSlug)) {
    throw new Error(`Invalid personaSlug "${raw.personaSlug}" in ${sourcePath}`)
  }
  const parsedPersona = AudiencePersonaCardSchema.parse(raw.audiencePersona)
  const parsedDocCi = DocCiFileConfigSchema.parse(raw.docCiConfig)
  if (!Array.isArray(raw.mandatoryClauses) || raw.mandatoryClauses.length === 0) {
    throw new Error(`Scenario "${raw.id}" must define at least one mandatoryClause`)
  }
  return { ...raw, audiencePersona: parsedPersona, docCiConfig: parsedDocCi }
}

export function loadScenarios(
  datasetDir: string = DEFAULT_DATASET_DIR,
  scenarioFilter?: string,
): BenchmarkScenario[] {
  if (!existsSync(datasetDir)) {
    throw new Error(`Dataset directory not found: ${datasetDir}`)
  }
  const entries = readdirSync(datasetDir)
    .filter((name) => {
      const full = path.join(datasetDir, name)
      return statSync(full).isDirectory() && existsSync(path.join(full, 'scenario.json'))
    })
    .sort((a, b) => a.localeCompare(b))

  const scenarios: BenchmarkScenario[] = []
  for (const dirName of entries) {
    if (scenarioFilter && dirName !== scenarioFilter) continue
    const scenarioPath = path.join(datasetDir, dirName, 'scenario.json')
    const parsed = validateScenario(readJsonFile<BenchmarkScenario>(scenarioPath), scenarioPath)
    if (parsed.id !== dirName) {
      throw new Error(`Scenario folder "${dirName}" does not match scenario.json id "${parsed.id}"`)
    }
    scenarios.push(parsed)
  }

  if (scenarioFilter && scenarios.length === 0) {
    throw new Error(`Scenario "${scenarioFilter}" not found in ${datasetDir}`)
  }
  return scenarios
}

export function readMarkdownFilesFromDir(dirPath: string): CandidateDocument[] {
  const names = readdirSync(dirPath)
    .filter((f) => /\.(?:md|markdown)$/i.test(f) && statSync(path.join(dirPath, f)).isFile())
    .sort((a, b) => a.localeCompare(b))
  return names.map((name) => ({
    label: name,
    content: readFileSync(path.join(dirPath, name), 'utf8'),
  }))
}

export function loadBuiltinCandidate(
  scenarioId: string,
  methodId: BuiltinMethodId,
  datasetDir: string = DEFAULT_DATASET_DIR,
): CandidateBundle {
  const candDir = path.join(datasetDir, scenarioId, 'candidates', methodId)
  if (!existsSync(candDir)) {
    throw new Error(`Built-in candidate directory missing: ${candDir}`)
  }
  const documents = readMarkdownFilesFromDir(candDir)
  if (documents.length === 0) {
    throw new Error(`Built-in candidate "${candDir}" contains no .md files`)
  }
  const metaPath = path.join(candDir, 'meta.json')
  const meta = existsSync(metaPath) ? readJsonFile<CandidateMeta>(metaPath) : undefined
  return {
    methodId,
    methodName: meta?.methodName ?? BUILTIN_METHOD_LABELS[methodId],
    scenarioId,
    documents,
    meta,
  }
}

export function parseMethodSelector(raw?: string): BuiltinMethodId[] {
  if (!raw || !raw.trim()) return [...BUILTIN_METHOD_IDS]
  const map: Record<string, BuiltinMethodId> = {
    a: 'method-a-monolith',
    'method-a': 'method-a-monolith',
    'method-a-monolith': 'method-a-monolith',
    b: 'method-b-engineering',
    'method-b': 'method-b-engineering',
    'method-b-engineering': 'method-b-engineering',
    c: 'method-c-xuzhang-full',
    'method-c': 'method-c-xuzhang-full',
    'method-c-xuzhang-full': 'method-c-xuzhang-full',
  }
  const selected: BuiltinMethodId[] = []
  for (const token of raw.split(',').map((s) => s.trim().toLowerCase()).filter(Boolean)) {
    const resolved = map[token]
    if (!resolved) {
      throw new Error(`Unknown method selector "${token}". Valid: a, b, c or full method-* id.`)
    }
    if (!selected.includes(resolved)) selected.push(resolved)
  }
  return selected
}

export function loadCustomCandidatesFromDir(
  dirPath: string,
  methodName: string,
  scenarios: readonly BenchmarkScenario[],
): CandidateBundle[] {
  const absDir = path.resolve(dirPath)
  if (!existsSync(absDir) || !statSync(absDir).isDirectory()) {
    throw new Error(`Candidate directory not found: ${absDir}`)
  }
  const methodId = `custom-${methodName.toLowerCase().replace(/[^a-z0-9_-]+/g, '-')}`
  const bundles: CandidateBundle[] = []

  const scenarioSubdirs = scenarios.filter((s) => {
    const sub = path.join(absDir, s.id)
    return existsSync(sub) && statSync(sub).isDirectory()
  })

  if (scenarioSubdirs.length > 0) {
    for (const s of scenarioSubdirs) {
      const subDir = path.join(absDir, s.id)
      const docs = readMarkdownFilesFromDir(subDir)
      if (docs.length === 0) throw new Error(`Custom candidate folder "${subDir}" has no .md files`)
      bundles.push({ methodId, methodName, scenarioId: s.id, documents: docs })
    }
    return bundles
  }

  if (scenarios.length === 1) {
    const docs = readMarkdownFilesFromDir(absDir)
    if (docs.length === 0) throw new Error(`Custom candidate directory "${absDir}" has no .md files`)
    bundles.push({ methodId, methodName, scenarioId: scenarios[0]!.id, documents: docs })
    return bundles
  }

  throw new Error(
    `No matching <scenario-id>/ subfolders found in "${absDir}". Pass --scenario <id> for a single-scenario flat directory.`,
  )
}

export function loadCustomCandidatesFromJson(
  jsonPath: string,
  methodName: string,
  scenarios: readonly BenchmarkScenario[],
): CandidateBundle[] {
  const absPath = path.resolve(jsonPath)
  if (!existsSync(absPath)) throw new Error(`Candidate JSON file not found: ${absPath}`)
  const payload = readJsonFile<Record<string, string | CandidateDocument[]>>(absPath)
  const methodId = `custom-${methodName.toLowerCase().replace(/[^a-z0-9_-]+/g, '-')}`
  const bundles: CandidateBundle[] = []

  for (const s of scenarios) {
    const entry = payload[s.id]
    if (!entry) continue
    const documents: CandidateDocument[] =
      typeof entry === 'string'
        ? [{ label: `${s.id}.md`, content: entry }]
        : entry.map((d, idx) => ({
            label: d.label || `doc-${idx + 1}.md`,
            content: String(d.content ?? ''),
          }))
    if (documents.length === 0 || documents.every((d) => !d.content.trim())) {
      throw new Error(`Candidate JSON entry for "${s.id}" is empty`)
    }
    bundles.push({ methodId, methodName, scenarioId: s.id, documents })
  }

  if (bundles.length === 0) {
    throw new Error(`Candidate JSON "${absPath}" matched none of the selected scenarios`)
  }
  return bundles
}

export function auditDatasetHygiene(
  datasetDir: string = DEFAULT_DATASET_DIR,
): Array<{ file: string; issue: string }> {
  const issues: Array<{ file: string; issue: string }> = []
  const walk = (dir: string): void => {
    for (const entry of readdirSync(dir)) {
      const full = path.join(dir, entry)
      const st = statSync(full)
      if (st.isDirectory()) {
        walk(full)
      } else if (/\.(?:json|md|markdown)$/i.test(entry)) {
        const text = readFileSync(full, 'utf8')
        const rel = path.relative(datasetDir, full).replace(/\\/g, '/')
        if (containsSecretMaterial(text)) {
          issues.push({ file: rel, issue: 'containsSecretMaterial triggered' })
        }
        if (containsPiiOrHostPath(text)) {
          issues.push({ file: rel, issue: 'containsPiiOrHostPath triggered' })
        }
      }
    }
  }
  walk(datasetDir)
  return issues
}
