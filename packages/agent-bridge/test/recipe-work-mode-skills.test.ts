import { readdir, readFile } from 'node:fs/promises'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { describe, expect, it } from 'vitest'

const __dirname = path.dirname(fileURLToPath(import.meta.url))
const RECIPE_SKILLS_ROOT = path.resolve(__dirname, '..', 'skills', 'recipes')

const EXPECTED_RECIPE_SKILLS: Record<string, readonly string[]> = {
  'bid-delivery-v1': [
    'customer-service-guide',
    'modular-doc-engineering',
    'multi-draft-batch',
    'red-blue-review',
    'skeleton-blueprint',
    'swarm-delivery',
    'vault-asset-compounding',
  ],
  'general-workspace-v1': [
    'customer-service-guide',
    'independent-quality-review',
    'multi-option-explore',
    'prototype-and-app-craft',
    'structured-deliverable-craft',
  ],
  'miniprogram-devops-v1': [
    'align-iterate',
    'customer-service-guide',
    'multi-prototype-race',
    'readonly-ops-diagnose',
    'red-blue-release-audit',
    'web-deploy-and-git-flow',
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

const FORBIDDEN_UI_MODE_SWITCHER_PATTERNS: readonly RegExp[] = [
  /\bmode switcher\b/i,
  /\bswitch(?:ing)? (?:to|into) (?:`|「)/i,
  /\bactiveWorkMode\b/,
  /\bworkModes\b/,
]

const FORBIDDEN_INTERNAL_HOST_PATTERNS: readonly RegExp[] = [
  /\bmodpc-lan\b/i,
  /\bDESKTOP-[A-Z0-9]+\b/,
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

describe('Site-Isolated Recipe Skills & Main-Agent Customer-Service Guides (Skills-Only Architecture)', () => {
  it('1. maintains exact recipe directory and 18-skill parity (3 customer-service-guides + 15 vertical craft skills)', async () => {
    const recipeDirs = (await readdir(RECIPE_SKILLS_ROOT, { withFileTypes: true }))
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort()
    expect(recipeDirs).toEqual(Object.keys(EXPECTED_RECIPE_SKILLS).sort())

    let totalSkills = 0
    for (const [recipeId, expectedSkills] of Object.entries(EXPECTED_RECIPE_SKILLS)) {
      const recipeDir = path.join(RECIPE_SKILLS_ROOT, recipeId)
      const entries = await readdir(recipeDir, { withFileTypes: true })
      expect(entries.every((e) => e.isDirectory()), `${recipeId} should only contain skill directories`).toBe(true)
      const actualSkills = entries.map((e) => e.name).sort()
      expect(actualSkills).toEqual([...expectedSkills].sort())
      totalSkills += actualSkills.length
    }
    expect(totalSkills).toBe(18)
  })

  it('2. validates YAML frontmatter, valid skill names, line budget, LF endings, zero secrets, and zero UI mode-switcher wording', async () => {
    for (const [recipeId, expectedSkills] of Object.entries(EXPECTED_RECIPE_SKILLS)) {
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
        expect(fm.description.length, `${recipeId}/${skillName} description too short`).toBeGreaterThanOrEqual(60)
        expect(fm.description.length, `${recipeId}/${skillName} description too long`).toBeLessThanOrEqual(400)
        expect(fm.body.length).toBeGreaterThan(1200)

        const lineCount = raw.trimEnd().split('\n').length
        const minLines = skillName === 'customer-service-guide' ? 60 : 90
        expect(lineCount, `${recipeId}/${skillName}/SKILL.md line count=${lineCount}`).toBeGreaterThanOrEqual(minLines)
        expect(lineCount, `${recipeId}/${skillName}/SKILL.md line count=${lineCount}`).toBeLessThanOrEqual(150)

        for (const secretRe of SECRET_LITERAL_PATTERNS) {
          expect(raw, `${recipeId}/${skillName}/SKILL.md matched secret pattern ${secretRe}`).not.toMatch(secretRe)
        }
        for (const switcherRe of FORBIDDEN_UI_MODE_SWITCHER_PATTERNS) {
          expect(raw, `${recipeId}/${skillName}/SKILL.md contains UI mode-switcher wording ${switcherRe}`).not.toMatch(
            switcherRe,
          )
        }
        for (const hostRe of FORBIDDEN_INTERNAL_HOST_PATTERNS) {
          expect(raw, `${recipeId}/${skillName}/SKILL.md leaked internal hostname ${hostRe}`).not.toMatch(hostRe)
        }
        expect(raw, `${recipeId}/${skillName} should enforce plain-business / zero internal jargon boundary`).toMatch(
          /Zero Internal Jargon/i,
        )
      }
    }
  })

  it('3. verifies both customer-service-guide skills orient naturally to their site skills without rigid checklists', async () => {
    const readSkill = (recipeId: string, skillName: string) =>
      readFile(path.join(RECIPE_SKILLS_ROOT, recipeId, skillName, 'SKILL.md'), 'utf8')

    const bidGuide = await readSkill('bid-delivery-v1', 'customer-service-guide')
    for (const sibling of [
      'skeleton-blueprint',
      'multi-draft-batch',
      'swarm-delivery',
      'modular-doc-engineering',
      'red-blue-review',
      'vault-asset-compounding',
    ]) {
      expect(bidGuide, `bid customer-service-guide should point to ${sibling}`).toContain(sibling)
    }
    expect(bidGuide).toContain('《审稿整改对照单》')
    expect(bidGuide).not.toMatch(/^- \[ \]/m)

    const xgfGuide = await readSkill('miniprogram-devops-v1', 'customer-service-guide')
    for (const sibling of [
      'align-iterate',
      'multi-prototype-race',
      'red-blue-release-audit',
      'readonly-ops-diagnose',
      'web-deploy-and-git-flow',
    ]) {
      expect(xgfGuide, `miniprogram customer-service-guide should point to ${sibling}`).toContain(sibling)
    }
    expect(xgfGuide).toContain('webPreviews')
    expect(xgfGuide).toContain('previewQr')
    expect(xgfGuide).toContain('container_report_feedback')
    expect(xgfGuide).not.toMatch(/^- \[ \]/m)

    const generalGuide = await readSkill('general-workspace-v1', 'customer-service-guide')
    for (const sibling of [
      'prototype-and-app-craft',
      'structured-deliverable-craft',
      'multi-option-explore',
      'independent-quality-review',
    ]) {
      expect(generalGuide, `general customer-service-guide should point to ${sibling}`).toContain(sibling)
    }
    expect(generalGuide).not.toMatch(/^- \[ \]/m)
    expect(generalGuide).not.toMatch(/标书|招标|废标|弱电|青禾/)
  })

  it('4. verifies core domain craft & safety invariants across vertical skills', async () => {
    const readSkill = (recipeId: string, skillName: string) =>
      readFile(path.join(RECIPE_SKILLS_ROOT, recipeId, skillName, 'SKILL.md'), 'utf8')

    const skeleton = await readSkill('bid-delivery-v1', 'skeleton-blueprint')
    expect(skeleton).toContain('working/doc-contract.md')
    expect(skeleton).toContain('working/modules/')
    expect(skeleton).toContain('modular-doc-engineering')

    const redBlueDoc = await readSkill('bid-delivery-v1', 'red-blue-review')
    expect(redBlueDoc).toContain('《审稿整改对照单》')
    expect(redBlueDoc).toContain('BLOCKER')
    expect(redBlueDoc).toContain('待客户补件')

    const swarmDelivery = await readSkill('bid-delivery-v1', 'swarm-delivery')
    expect(swarmDelivery).toContain('working/doc-contract.md')
    expect(swarmDelivery).toContain('working/modules/')
    expect(swarmDelivery).toContain('verifier')

    const modularFloor = await readSkill('bid-delivery-v1', 'modular-doc-engineering')
    expect(modularFloor).toContain('working/data/')
    expect(modularFloor).toContain('working/doc-contract.md')
    expect(modularFloor).toContain('compiled artifacts')
    expect(modularFloor).toContain('container_doc_assemble')
    expect(modularFloor).toContain('container_doc_ci_run')
    expect(modularFloor).toContain('vault-asset-compounding')

    const vaultCompound = await readSkill('bid-delivery-v1', 'vault-asset-compounding')
    expect(vaultCompound).toContain('assets/data-schemas/')
    expect(vaultCompound).toContain('assets/styles/')
    expect(vaultCompound).toContain('assets/charts/')
    expect(vaultCompound).toContain('assets/modules/')
    expect(vaultCompound).toContain('container_vault_search')
    expect(vaultCompound).toContain('container_propose_vault')
    expect(vaultCompound).toContain('container_vault_link')

    const redBlueRelease = await readSkill('miniprogram-devops-v1', 'red-blue-release-audit')
    expect(redBlueRelease).toContain('0 P0 / 0 P1')
    expect(redBlueRelease).toContain('approval_gate')
    expect(redBlueRelease).toContain('rollbackCommand')

    const readonlyOps = await readSkill('miniprogram-devops-v1', 'readonly-ops-diagnose')
    expect(readonlyOps).toContain('readonly_first')
    expect(readonlyOps).toContain('ssh-workspace')
    expect(readonlyOps).toContain('container_ops_inspect')
    expect(readonlyOps).toContain('container_ops_execute')
    expect(readonlyOps).toContain('approval_gate')
    expect(readonlyOps).toContain('rollbackCommand')

    const alignIterate = await readSkill('miniprogram-devops-v1', 'align-iterate')
    expect(alignIterate).toContain('web-deploy-and-git-flow')

    const webDeployGit = await readSkill('miniprogram-devops-v1', 'web-deploy-and-git-flow')
    expect(webDeployGit).toContain('container_git_workspace')
    expect(webDeployGit).toContain('container_ssh_workspace')
    expect(webDeployGit).toContain('container_web_deploy')
    expect(webDeployGit).toContain('agentdeploy')
    expect(webDeployGit).toContain('protectedBranches')
    expect(webDeployGit).toContain('create_pr')
    expect(webDeployGit).toContain('approval_gate')
    expect(webDeployGit).toContain('approvalCardId')
    expect(webDeployGit).toContain('rollbackImage')
    expect(webDeployGit).toContain('webPreviews')
  })
})
