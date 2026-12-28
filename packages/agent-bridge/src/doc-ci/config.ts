// Config loading, legacy `.doc-ci.json` rule synthesis, directory file collection,
// and Audience Persona card parsing/resolution for the Layer 4 Document CI Engine.
import { lstat, readdir, readFile } from 'node:fs/promises'
import path from 'node:path'
import {
  AudiencePersonaCardSchema,
  DOC_CI_LEGACY_FILENAME,
  DOC_CI_PRIMARY_FILENAME,
  DocCiFileConfigSchema,
  type AudiencePersonaCard,
  type DocCiFileConfig,
  type DocCiRuleConfig,
} from '../doc-engineering-types.ts'
import { resolveSafeSandboxFile } from '../doc-assembler.ts'
import { isPathSafelyInsideRoot } from '../path-safety.ts'
import { CHECKABLE_EXTENSIONS, HEADING_RE, MAX_CI_FILES } from './shared.ts'

export interface LoadedDocCiConfig {
  configPath: string
  isPrimaryDocci: boolean
  config: DocCiFileConfig
  effectiveRules: DocCiRuleConfig[]
  prePublishGateEnabled: boolean
}

function synthesizeLegacyRules(cfg: DocCiFileConfig): DocCiRuleConfig[] {
  const rules: DocCiRuleConfig[] = []
  const hasLegacyTerminology =
    Boolean(cfg.forbiddenTerms?.length) || Boolean(cfg.glossary?.length)
  if (hasLegacyTerminology) {
    const terms = (cfg.glossary ?? []).map((item) =>
      typeof item === 'string'
        ? { canonical: item }
        : {
            canonical: item.canonical,
            aliases: item.aliases,
            forbiddenVariants: item.forbiddenVariants ?? item.forbidden_variants,
          },
    )
    rules.push({
      id: 'legacy-terminology',
      type: 'terminology_consistency',
      severity: 'error',
      enabled: true,
      options: {
        terms,
        forbiddenTerms: cfg.forbiddenTerms ?? [],
        allowedTerms: cfg.allowedTerms ?? [],
      },
    })
  }
  if (cfg.maxAdjacentOverlap !== undefined) {
    rules.push({
      id: 'legacy-duplicate-blocks',
      type: 'no_duplicate_blocks',
      severity: 'warn',
      enabled: true,
      options: {
        similarityThreshold: cfg.maxAdjacentOverlap,
      },
    })
  }
  return rules
}

/**
 * Load optional project CI config:
 *   1. Explicit `configPath` if provided (throws if missing).
 *   2. `<sandboxDir>/.docci.json` (primary Layer 4 config; prePublishGate defaults to `true`).
 *   3. `<sandboxDir>/.doc-ci.json` (PR #129 legacy config; prePublishGate defaults to `true` only if
 *      explicitly enabled or if declarative `rules[]` are present).
 */
export async function loadDocCiConfig(
  sandboxDir: string,
  explicitConfigPath?: string,
): Promise<LoadedDocCiConfig | null> {
  const root = path.resolve(sandboxDir)
  const candidates = explicitConfigPath
    ? [{ rel: explicitConfigPath, primary: true, required: true }]
    : [
        { rel: DOC_CI_PRIMARY_FILENAME, primary: true, required: false },
        { rel: DOC_CI_LEGACY_FILENAME, primary: false, required: false },
      ]

  for (const cand of candidates) {
    const { cleanRel, absPath } = await resolveSafeSandboxFile(root, cand.rel)
    let st
    try {
      st = await lstat(absPath)
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') {
        if (cand.required) throw new Error(`Document CI config not found: ${cleanRel}`)
        continue
      }
      throw err
    }
    if (st.isSymbolicLink() || !(await isPathSafelyInsideRoot(root, absPath))) {
      throw new Error(`Refusing unsafe CI config outside sandbox: ${cleanRel}`)
    }
    const raw = JSON.parse(await readFile(absPath, 'utf8')) as unknown
    const parsed = DocCiFileConfigSchema.parse(raw)
    const explicitRules = parsed.rules ?? []
    const effectiveRules =
      explicitRules.length > 0 ? explicitRules : synthesizeLegacyRules(parsed)

    const prePublishGateEnabled =
      parsed.prePublishGate !== undefined
        ? parsed.prePublishGate
        : cand.primary || explicitRules.length > 0

    return {
      configPath: cleanRel,
      isPrimaryDocci: cand.primary,
      config: parsed,
      effectiveRules,
      prePublishGateEnabled,
    }
  }
  return null
}

export async function collectFilesInDir(
  sandboxRoot: string,
  dirPath: string,
  out: string[],
  seen: Set<string>,
): Promise<void> {
  if (out.length >= MAX_CI_FILES) return
  const entries = (await readdir(dirPath, { withFileTypes: true })).sort((a, b) =>
    a.name.localeCompare(b.name),
  )
  for (const entry of entries) {
    if (out.length >= MAX_CI_FILES) break
    if (entry.name.startsWith('.')) continue
    const full = path.join(dirPath, entry.name)
    if (!(await isPathSafelyInsideRoot(sandboxRoot, full))) continue
    if (entry.isDirectory()) {
      await collectFilesInDir(sandboxRoot, full, out, seen)
    } else if (entry.isFile() && CHECKABLE_EXTENSIONS.has(path.extname(entry.name).toLowerCase())) {
      if (!seen.has(full)) {
        seen.add(full)
        out.push(full)
      }
    }
  }
}

export function parseMarkdownPersonaCard(md: string): Partial<AudiencePersonaCard> {
  const lines = md.replace(/\r\n/g, '\n').split('\n')
  const readSectionBullets = (headingPattern: RegExp): string[] => {
    const items: string[] = []
    let active = false
    for (const line of lines) {
      const hm = HEADING_RE.exec(line)
      if (hm) {
        active = headingPattern.test(hm[2] ?? '')
        continue
      }
      if (!active) continue
      const bm = /^\s*(?:[-*+]|\d+[.)])\s+(.+)$/.exec(line)
      if (bm?.[1]?.trim()) items.push(bm[1].trim())
    }
    return items
  }
  const readKeyValue = (keyPattern: RegExp): string | undefined => {
    for (const line of lines) {
      const m = line.match(/^\s*(?:[-*+]\s+)?(?:\*\*)?([^:*：]+)(?:\*\*)?\s*[:：]\s*(.+)$/)
      if (m && keyPattern.test(m[1]!.trim()) && m[2]!.trim()) {
        return m[2]!.trim()
      }
    }
    return undefined
  }
  const splitTerms = (raw: string | undefined): string[] =>
    raw
      ? raw
          .split(/[,，、;；]/)
          .map((s) => s.replace(/[`"'“”]/g, '').trim())
          .filter(Boolean)
      : []

  const targetAudience =
    readKeyValue(/^(?:目标群体|目标读者|受众|Target Audience|Audience)$/i) ??
    readSectionBullets(/目标群体|目标读者|受众|Target Audience/i).join('；')
  const evaluators = [
    ...splitTerms(readKeyValue(/^(?:评审人|审批人|决策者|Evaluators|Approvers)$/i)),
    ...readSectionBullets(/评审|审批|决策者|Evaluators|Approvers/i),
  ]
  const decisionCriteria = readSectionBullets(/评审标准|决策标准|关注点|Decision Criteria/i)
  const redLines = readSectionBullets(/红线|禁忌|底线|Red Lines/i)
  const forbiddenTerms = [
    ...splitTerms(readKeyValue(/^(?:禁用词|避免词汇|Forbidden Terms)$/i)),
    ...readSectionBullets(/禁用词|避免词汇|Forbidden Terms/i),
  ]
  const requiredFocusKeywords = splitTerms(
    readKeyValue(/^(?:核心关键词|必答关键词|Required Keywords|Focus Keywords)$/i),
  )
  const tone = readKeyValue(/^(?:语气|风格|表达偏好|Tone)$/i)

  return {
    ...(targetAudience ? { targetAudience } : {}),
    ...(evaluators.length > 0 ? { evaluators: [...new Set(evaluators)] } : {}),
    ...(decisionCriteria.length > 0 ? { decisionCriteria } : {}),
    ...(redLines.length > 0 ? { redLines } : {}),
    ...(forbiddenTerms.length > 0 ? { forbiddenTerms: [...new Set(forbiddenTerms)] } : {}),
    ...(requiredFocusKeywords.length > 0 ? { requiredFocusKeywords } : {}),
    ...(tone ? { tone } : {}),
  }
}

export async function resolveAudiencePersona(params: {
  sandboxRoot: string
  inlinePersona?: unknown
  personaPath?: string
  projectConfigPersona?: AudiencePersonaCard
  projectConfigPersonaPath?: string
}): Promise<{ card: Partial<AudiencePersonaCard> | null; source: string | null }> {
  if (params.inlinePersona && typeof params.inlinePersona === 'object') {
    const parsed = AudiencePersonaCardSchema.partial().safeParse(params.inlinePersona)
    if (parsed.success) return { card: parsed.data, source: 'inline' }
  }
  const candidatePath = params.personaPath ?? params.projectConfigPersonaPath
  if (candidatePath) {
    const { cleanRel, absPath } = await resolveSafeSandboxFile(params.sandboxRoot, candidatePath)
    try {
      const st = await lstat(absPath)
      if (!st.isSymbolicLink() && (await isPathSafelyInsideRoot(params.sandboxRoot, absPath))) {
        const raw = await readFile(absPath, 'utf8')
        if (cleanRel.toLowerCase().endsWith('.json') || raw.trim().startsWith('{')) {
          const parsed = AudiencePersonaCardSchema.partial().safeParse(JSON.parse(raw))
          if (parsed.success) return { card: parsed.data, source: cleanRel }
        } else {
          return { card: parseMarkdownPersonaCard(raw), source: cleanRel }
        }
      }
    } catch (err) {
      if ((err as NodeJS.ErrnoException)?.code !== 'ENOENT') throw err
    }
  }
  if (params.projectConfigPersona) {
    return { card: params.projectConfigPersona, source: 'doc-project.json' }
  }
  return { card: null, source: null }
}
