import { createHash } from 'node:crypto'
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'
import {
  AudiencePersonaCardSchema,
  DocCiRuleConfigSchema,
  parseMarkdownAudiencePersonaCard,
} from '../../../packages/container-protocol/src/doc-ci/index.ts'
import {
  PersonaBodyMdSchema,
  PersonaScopeSchema,
  PersonaSha256Schema,
  PersonaSlugSchema,
  PersonaTagsSchema,
  PersonaVerticalSchema,
  containsPiiOrHostPath,
  containsSecretMaterial,
} from '../../../packages/container-protocol/src/personas.ts'
import { loadScenarios } from '../src/loader.ts'
import {
  scoreFactualConsistency,
  scorePlainLanguageCraft,
  scoreStructuralDocCi,
} from '../src/scorers/index.ts'
import type { BenchmarkScenario, CandidateBundle } from '../src/types.ts'

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..', '..')
const PACKS_ROOT = path.join(REPO_ROOT, 'assets', 'cognitive-packs')
const FORBIDDEN_HOSTILE_RE = /(?:红队拆台破坏官|拆台|破坏官|挑刺机器)/

describe('Cognitive Asset Packs & Cross-Asset Discrimination Integrity', () => {
  it('validates all 5 Industry Evaluator Persona Packs against XuZhang protocol contracts, SHA-256, Markdown round-trip, and voice hygiene', () => {
    const manifest = JSON.parse(readFileSync(path.join(PACKS_ROOT, 'manifest.json'), 'utf8'))
    const personaIndex = JSON.parse(
      readFileSync(path.join(PACKS_ROOT, 'personas', 'index.json'), 'utf8'),
    )
    expect(personaIndex.personas).toHaveLength(5)
    expect(manifest.packs[0].slugs).toHaveLength(5)

    for (const entry of personaIndex.personas) {
      const jsonPath = path.join(PACKS_ROOT, 'personas', entry.jsonFile)
      const mdPath = path.join(PACKS_ROOT, 'personas', entry.mdFile)
      expect(existsSync(jsonPath)).toBe(true)
      expect(existsSync(mdPath)).toBe(true)

      const rawJson = readFileSync(jsonPath, 'utf8')
      const rawMd = readFileSync(mdPath, 'utf8')
      const pack = JSON.parse(rawJson)

      // Security, PII, and constructive reviewer voice checks
      expect(containsSecretMaterial(rawJson)).toBe(false)
      expect(containsSecretMaterial(rawMd)).toBe(false)
      expect(containsPiiOrHostPath(rawJson)).toBe(false)
      expect(containsPiiOrHostPath(rawMd)).toBe(false)
      expect(FORBIDDEN_HOSTILE_RE.test(rawJson)).toBe(false)
      expect(FORBIDDEN_HOSTILE_RE.test(rawMd)).toBe(false)

      // Exact SHA-256 match
      const actualSha = createHash('sha256').update(rawMd, 'utf8').digest('hex')
      expect(PersonaSha256Schema.parse(entry.sha256)).toBe(actualSha)

      // Persona Registry & Drawer contracts
      expect(PersonaSlugSchema.parse(pack.registryMeta.slug)).toBe(entry.slug)
      expect(PersonaScopeSchema.parse(pack.registryMeta.scope)).toBe('platform')
      expect(PersonaVerticalSchema.parse(pack.registryMeta.vertical)).toBe(entry.vertical)
      expect(PersonaTagsSchema.parse(pack.registryMeta.tags).length).toBeGreaterThan(0)
      expect(PersonaBodyMdSchema.parse(rawMd).length).toBeGreaterThan(100)

      const drawerCard = AudiencePersonaCardSchema.parse(pack.audiencePersona)
      expect(drawerCard.evaluators.length).toBeGreaterThan(0)
      expect(drawerCard.decisionCriteria.length).toBeGreaterThan(0)
      expect(drawerCard.redLines.length).toBeGreaterThan(0)

      // Markdown Persona Card round-trip parity
      const parsedMd = parseMarkdownAudiencePersonaCard(rawMd)
      const roundTripCard = AudiencePersonaCardSchema.parse(parsedMd)
      expect(roundTripCard.targetAudience.length).toBeGreaterThan(5)
      expect(roundTripCard.evaluators.length).toBeGreaterThan(0)
      expect(roundTripCard.decisionCriteria.length).toBeGreaterThan(0)
      expect(roundTripCard.redLines.length).toBeGreaterThan(0)
      expect(roundTripCard.forbiddenTerms.length).toBeGreaterThan(0)
      expect(roundTripCard.requiredFocusKeywords.length).toBeGreaterThan(0)
      expect(roundTripCard.tone?.length ?? 0).toBeGreaterThan(0)

      // Weighted dimensions sum strictly to 100 & valid starter Doc-CI rules
      const weightSum = pack.evaluationDimensions.reduce(
        (acc: number, d: { weight: number }) => acc + d.weight,
        0,
      )
      expect(weightSum).toBe(100)
      for (const rule of pack.starterDocCiRules) {
        expect(() => DocCiRuleConfigSchema.parse(rule)).not.toThrow()
      }
    }
  })

  it('proves 15/15 Golden Craft Good examples strictly outscore Bad examples on Craft AND Combined (Craft+Struct+Fact) with 60/60 span parity and 0 PII/secrets', () => {
    const gcIndex = JSON.parse(
      readFileSync(path.join(PACKS_ROOT, 'golden-craft', 'index.json'), 'utf8'),
    )
    const personaSlugs = new Set<string>(
      JSON.parse(readFileSync(path.join(PACKS_ROOT, 'personas', 'index.json'), 'utf8')).personas.map(
        (p: { slug: string }) => p.slug,
      ),
    )

    expect(gcIndex.domains).toHaveLength(5)
    let totalPairs = 0
    let totalDiagnostics = 0

    for (const dom of gcIndex.domains) {
      expect(personaSlugs.has(dom.personaSlug)).toBe(true)
      const domPath = path.join(PACKS_ROOT, 'golden-craft', dom.path)
      const rawDom = readFileSync(domPath, 'utf8')
      expect(containsSecretMaterial(rawDom)).toBe(false)
      expect(containsPiiOrHostPath(rawDom)).toBe(false)
      expect(FORBIDDEN_HOSTILE_RE.test(rawDom)).toBe(false)

      const data = JSON.parse(rawDom)
      expect(data.pairs).toHaveLength(3)

      for (const pair of data.pairs) {
        totalPairs += 1
        expect(personaSlugs.has(pair.personaSlug)).toBe(true)
        for (const diag of pair.diagnostics) {
          totalDiagnostics += 1
          expect(pair.badMarkdown.includes(diag.quotedSpan)).toBe(true)
        }

        const synthScenario: BenchmarkScenario = {
          id: pair.id,
          version: 'v1',
          title: pair.scenarioTitle,
          domain: pair.domain,
          personaSlug: pair.personaSlug,
          description: pair.scenarioTitle,
          turns: [],
          sourceMaterials: [],
          projectFacts: pair.projectFacts ?? {},
          audiencePersona: {
            targetAudience: pair.personaSlug,
            evaluators: [pair.personaSlug],
            structurePreferences: [],
            decisionCriteria: [],
            redLines: [],
            forbiddenTerms: [],
            allowedTerms: [],
            requiredFocusKeywords: [],
          },
          docCiConfig: { version: 1, prePublishGate: true, targets: [], rules: [] },
          mandatoryClauses: [],
          ooxmlExpectations: { minHeadings: 1, minTables: 0 },
        }

        const badBundle: CandidateBundle = {
          scenarioId: pair.id,
          methodId: 'bad',
          methodName: 'Bad',
          documents: [{ label: 'bad.md', content: pair.badMarkdown }],
        }
        const goodBundle: CandidateBundle = {
          scenarioId: pair.id,
          methodId: 'good',
          methodName: 'Good',
          documents: [{ label: 'good.md', content: pair.goodMarkdown }],
        }

        const badCraft = scorePlainLanguageCraft(synthScenario, badBundle)
        const goodCraft = scorePlainLanguageCraft(synthScenario, goodBundle)
        expect(goodCraft.score, `${pair.id} Craft: Good(${goodCraft.score}) > Bad(${badCraft.score})`).toBeGreaterThan(badCraft.score)

        const badCombined =
          badCraft.score +
          scoreStructuralDocCi(synthScenario, badBundle).score +
          scoreFactualConsistency(synthScenario, badBundle).score
        const goodCombined =
          goodCraft.score +
          scoreStructuralDocCi(synthScenario, goodBundle).score +
          scoreFactualConsistency(synthScenario, goodBundle).score

        expect(
          goodCombined,
          `${pair.id} Combined(65): Good(${goodCombined.toFixed(2)}) > Bad(${badCombined.toFixed(2)})`,
        ).toBeGreaterThan(badCombined)
      }
    }

    expect(totalPairs).toBe(15)
    expect(totalDiagnostics).toBeGreaterThanOrEqual(45)

    // Verify all 7 benchmark scenarios reference valid canonical persona slugs
    const benchScenarios = loadScenarios()
    expect(benchScenarios.length).toBe(7)
    for (const sc of benchScenarios) {
      expect(personaSlugs.has(sc.personaSlug)).toBe(true)
    }
  })
})
