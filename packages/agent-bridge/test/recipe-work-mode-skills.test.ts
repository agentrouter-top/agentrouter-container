import { readdir, readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const RECIPE_SKILLS_ROOT = path.resolve(__dirname, '..', 'skills', 'recipes')

const EXPECTED_RECIPE_MODE_SKILLS: Record<string, readonly string[]> = {
  'bid-delivery-v1': [
    'modular-doc-engineering',
    'multi-draft-batch',
    'skeleton-blueprint',
    'red-blue-review',
    'swarm-delivery',
  ],
  'miniprogram-devops-v1': [
    'align-iterate',
    'multi-prototype-race',
    'readonly-ops-diagnose',
    'red-blue-release-audit',
  ],
}

const EXPECTED_UI_WORK_MODE_IDS: Record<string, readonly string[]> = {
  'bid-delivery-v1': [
    'multi-draft-batch',
    'skeleton-blueprint',
    'red-blue-review',
    'swarm-delivery',
  ],
  'miniprogram-devops-v1': [
    'align-iterate',
    'multi-prototype-race',
    'readonly-ops-diagnose',
    'red-blue-release-audit',
  ],
}

const VALID_SKILL_NAME_RE = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
const LEADING_FRONTMATTER_RE = /^---\n([\s\S]*?)\n---(?:\n|$)/

const SECRET_LITERAL_PATTERNS: readonly RegExp[] = [
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /\bsk-[A-Za-z0-9]{16,}\b/,
  /\bart_[A-Za-z0-9]{16,}\b/,
  /\bghp_[A-Za-z0-9]{20,}\b/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /password\s*[:=]\s*["'][^"'\s]{4,}/i,
]

function parseFrontmatter(raw: string): { name: string | null; description: string; body: string } {
  const match = raw.match(LEADING_FRONTMATTER_RE)
  if (!match) {
    throw new Error('Missing leading LF YAML frontmatter block at line 1')
  }
  const fmBlock = match[1] ?? ''
  const body = raw.slice(match[0].length).trim()
  const nameMatch = fmBlock.match(/^name:\s*([a-zA-Z0-9._-]+)\s*$/m)
  const foldedMatch = fmBlock.match(/^description:\s*[>|]-?\n((?:[ \t]+.+\n?)+)/m)
  const description = foldedMatch?.[1]
    ? foldedMatch[1]
        .split('\n')
        .map((line) => line.trim())
        .filter(Boolean)
        .join(' ')
    : (fmBlock.match(/^description:\s*(.+)\s*$/m)?.[1]?.trim().replace(/^["']|["']$/g, '') ?? '')
  return { name: nameMatch?.[1]?.trim() ?? null, description, body }
}

describe('Recipe Work Mode Site-Specific SKILL.md Playbooks (Phase 1 PR 2)', () => {
  it('1. maintains exact 1:1 recipe directory and 9 skill parity (8 UI modes + modular-doc-engineering floor) with zero stray entries', async () => {
    const recipeDirs = (await readdir(RECIPE_SKILLS_ROOT, { withFileTypes: true }))
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort()
    expect(recipeDirs).toEqual(Object.keys(EXPECTED_RECIPE_MODE_SKILLS).sort())

    const seenGlobally = new Set<string>()
    for (const [recipeId, expectedSkills] of Object.entries(EXPECTED_RECIPE_MODE_SKILLS)) {
      const recipeDir = path.join(RECIPE_SKILLS_ROOT, recipeId)
      const entries = await readdir(recipeDir, { withFileTypes: true })
      expect(entries.every((e) => e.isDirectory()), `${recipeId} should only contain skill directories`).toBe(true)
      const actualSkills = entries.map((e) => e.name).sort()
      expect(actualSkills).toEqual([...expectedSkills].sort())
      for (const skill of actualSkills) {
        expect(seenGlobally.has(skill), `Duplicate skill name across recipes: ${skill}`).toBe(false)
        seenGlobally.add(skill)
      }
    }
    expect(seenGlobally.size).toBe(9)
    for (const [recipeId, uiModeIds] of Object.entries(EXPECTED_UI_WORK_MODE_IDS)) {
      for (const modeId of uiModeIds) {
        expect(EXPECTED_RECIPE_MODE_SKILLS[recipeId]).toContain(modeId)
      }
    }
  })

  it('2. validates YAML frontmatter, skill names, practical 90..150 line budget, LF endings, and zero secret literals across all 9 SKILL.md files', async () => {
    for (const [recipeId, expectedSkills] of Object.entries(EXPECTED_RECIPE_MODE_SKILLS)) {
      for (const skillName of expectedSkills) {
        const skillDir = path.join(RECIPE_SKILLS_ROOT, recipeId, skillName)
        const dirEntries = await readdir(skillDir)
        expect(dirEntries, `${recipeId}/${skillName} should contain only SKILL.md`).toEqual(['SKILL.md'])

        const raw = await readFile(path.join(skillDir, 'SKILL.md'), 'utf8')
        expect(raw.includes('\r'), `${recipeId}/${skillName}/SKILL.md must use LF endings`).toBe(false)
        expect(raw.endsWith('\n'), `${recipeId}/${skillName}/SKILL.md must end with newline`).toBe(true)

        const fm = parseFrontmatter(raw)
        expect(fm.name).toBe(skillName)
        expect(fm.name).toMatch(VALID_SKILL_NAME_RE)
        expect(fm.description.length, `${skillName} description too short`).toBeGreaterThanOrEqual(60)
        expect(fm.description.length, `${skillName} description too long`).toBeLessThanOrEqual(400)
        expect(fm.body.length).toBeGreaterThan(1500)

        const lineCount = raw.trimEnd().split('\n').length
        expect(lineCount, `${recipeId}/${skillName}/SKILL.md line count=${lineCount}`).toBeGreaterThanOrEqual(90)
        expect(lineCount, `${recipeId}/${skillName}/SKILL.md line count=${lineCount}`).toBeLessThanOrEqual(150)

        for (const secretRe of SECRET_LITERAL_PATTERNS) {
          expect(raw, `${recipeId}/${skillName}/SKILL.md matched secret pattern ${secretRe}`).not.toMatch(secretRe)
        }
        expect(raw, `${skillName} should enforce plain-business / zero internal jargon boundary`).toMatch(
          /Zero Internal Jargon/i,
        )
      }
    }
  })

  it('3. verifies key mode-specific workflow invariants across 小书桌 and 小工坊 playbooks', async () => {
    const readSkill = (recipeId: string, skillName: string) =>
      readFile(path.join(RECIPE_SKILLS_ROOT, recipeId, skillName, 'SKILL.md'), 'utf8')

    // 小书桌 modes + foundational quality-floor skill
    const skeleton = await readSkill('bid-delivery-v1', 'skeleton-blueprint')
    expect(skeleton).toContain('container_post_card')
    expect(skeleton).toContain('container_facts_ledger')
    expect(skeleton).toContain('style-contract.md')
    expect(skeleton).toContain('modular-doc-engineering')
    expect(skeleton).toContain('working/doc-contract.md')
    expect(skeleton).toContain('working/modules/')
    expect(skeleton).toContain('swarm-delivery')
    expect(skeleton).toContain('multi-draft-batch')

    const multiDraft = await readSkill('bid-delivery-v1', 'multi-draft-batch')
    expect(multiDraft).toContain('2–3')
    expect(multiDraft).toContain('container_artifact_archive')
    expect(multiDraft).toContain('XuZhangArtifact?.selectChoice')
    expect(multiDraft).toContain('modular-doc-engineering')
    expect(multiDraft).toContain('working/doc-contract.md')

    const redBlueDoc = await readSkill('bid-delivery-v1', 'red-blue-review')
    expect(redBlueDoc).toContain('《审稿整改对照单》')
    expect(redBlueDoc).toContain('BLOCKER')
    expect(redBlueDoc).toContain('MAJOR')
    expect(redBlueDoc).toContain('待客户补件')
    expect(redBlueDoc).toContain('modular-doc-engineering')
    expect(redBlueDoc).toContain('working/doc-contract.md')

    const swarmDelivery = await readSkill('bid-delivery-v1', 'swarm-delivery')
    expect(swarmDelivery).toContain('modular-doc-engineering')
    expect(swarmDelivery).toContain('working/doc-contract.md')
    expect(swarmDelivery).toContain('exclusive')
    expect(swarmDelivery).toContain('verifier')
    expect(swarmDelivery).toContain('container_doc_assemble')
    expect(swarmDelivery).toContain('container_doc_ci_run')

    const modularFloor = await readSkill('bid-delivery-v1', 'modular-doc-engineering')
    expect(modularFloor).toContain('working/doc-contract.md')
    expect(modularFloor).toContain('container_facts_ledger')
    expect(modularFloor).toContain('container_doc_assemble')
    expect(modularFloor).toContain('container_doc_ci_run')
    expect(modularFloor).toContain('exclusive')

    // 小工坊 modes
    const alignIterate = await readSkill('miniprogram-devops-v1', 'align-iterate')
    expect(alignIterate).toContain('webPreviews')
    expect(alignIterate).toContain('previewQr')
    expect(alignIterate).toContain('miniGame')
    expect(alignIterate).toContain('container_report_feedback')

    const multiProto = await readSkill('miniprogram-devops-v1', 'multi-prototype-race')
    expect(multiProto).toContain('2–3')
    expect(multiProto).toContain('working/prototypes/')
    expect(multiProto).toContain('webPreviews')

    const redBlueRelease = await readSkill('miniprogram-devops-v1', 'red-blue-release-audit')
    expect(redBlueRelease).toContain('0 P0 / 0 P1')
    expect(redBlueRelease).toContain('approval_gate')
    expect(redBlueRelease).toContain('rollbackCommand')
    expect(redBlueRelease).toContain('container_mp_upload')
    expect(redBlueRelease).toContain('container_ops_execute')

    const readonlyOps = await readSkill('miniprogram-devops-v1', 'readonly-ops-diagnose')
    expect(readonlyOps).toContain('readonly_first')
    expect(readonlyOps).toContain('ssh-workspace')
    expect(readonlyOps).toContain('container_ops_inspect')
    expect(readonlyOps).toContain('container_ops_logs')
    expect(readonlyOps).toContain('container_ops_execute')
    expect(readonlyOps).toContain('approval_gate')
    expect(readonlyOps).toContain('rollbackCommand')
  })
})
