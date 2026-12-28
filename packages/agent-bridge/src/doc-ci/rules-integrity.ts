// Fact, reference, persona, and custom-regex integrity rules for the Layer 4 Document CI Engine:
//   - `numeric_consistency`
//   - `vault_ref_integrity`
//   - `audience_persona_check`
//   - `custom_regex`
import { createHash } from 'node:crypto'
import { lstat, readFile } from 'node:fs/promises'
import type {
  AudiencePersonaCard,
  DocCiFinding,
  VaultLinkEntry,
} from '../doc-engineering-types.ts'
import { VAULT_REF_URI_RE, resolveSafeSandboxFile } from '../doc-assembler.ts'
import { isPathSafelyInsideRoot } from '../path-safety.ts'
import { resolveAudiencePersona } from './config.ts'
import {
  FENCE_RE,
  NUMERIC_ASSERTION_RE,
  makeSnippet,
  normalizeNumericValue,
  type LoadedTargetFile,
} from './shared.ts'

export function runNumericConsistency(
  ruleId: string,
  severity: 'error' | 'warn',
  options: Record<string, unknown>,
  projectFacts: Record<string, string | number | boolean>,
  files: readonly LoadedTargetFile[],
  findings: DocCiFinding[],
): void {
  const canonicalFacts = new Map<string, string>()
  for (const [k, v] of Object.entries(projectFacts)) {
    const valStr = String(v).trim()
    if (/\d/.test(valStr)) canonicalFacts.set(k.trim(), valStr)
  }
  if (options.facts && typeof options.facts === 'object' && !Array.isArray(options.facts)) {
    for (const [k, v] of Object.entries(options.facts as Record<string, unknown>)) {
      if (typeof v === 'string' || typeof v === 'number') {
        canonicalFacts.set(k.trim(), String(v).trim())
      }
    }
  }

  const autoDetect = options.autoDetectContradictions !== false
  const trackedMetrics = Array.isArray(options.metrics)
    ? new Set(
        options.metrics
          .filter((m): m is string => typeof m === 'string' && m.trim().length > 0)
          .map((m) => m.trim()),
      )
    : null

  const seenMetricValues = new Map<
    string,
    { rawValue: string; normValue: string; file: string; line: number }
  >()

  for (const f of files) {
    let inFence = false
    for (let i = 0; i < f.lines.length; i += 1) {
      const lineNo = i + 1
      const line = f.lines[i]!
      if (FENCE_RE.test(line)) {
        inFence = !inFence
        continue
      }
      if (inFence) continue

      for (const m of line.matchAll(NUMERIC_ASSERTION_RE)) {
        const label = (m[1] ?? '').trim()
        const rawVal = (m[2] ?? '').trim()
        if (!label || !rawVal) continue
        const normVal = normalizeNumericValue(rawVal)

        // Check against declared canonical facts first
        const expected = canonicalFacts.get(label)
        if (expected !== undefined) {
          const normExpected = normalizeNumericValue(expected)
          if (normVal !== normExpected) {
            findings.push({
              ruleId,
              rule: 'numeric_consistency',
              severity,
              file: f.label,
              line: lineNo,
              matched: `${label}: ${rawVal}`,
              message: `Numeric value for '${label}' is '${rawVal}', contradicting canonical fact '${expected}'`,
              snippet: makeSnippet(line),
            })
          }
          continue
        }

        if (!autoDetect) continue
        if (trackedMetrics && !trackedMetrics.has(label)) continue

        const prior = seenMetricValues.get(label)
        if (!prior) {
          seenMetricValues.set(label, {
            rawValue: rawVal,
            normValue: normVal,
            file: f.label,
            line: lineNo,
          })
        } else if (prior.normValue !== normVal) {
          findings.push({
            ruleId,
            rule: 'numeric_consistency',
            severity,
            file: f.label,
            line: lineNo,
            relatedFile: prior.file,
            relatedLine: prior.line,
            matched: `${label}: ${rawVal}`,
            message: `Numeric contradiction for '${label}': '${rawVal}' conflicts with '${prior.rawValue}' at ${prior.file}:${prior.line}`,
            snippet: makeSnippet(line),
          })
        }
      }
    }
  }
}

export async function runVaultRefIntegrity(
  ruleId: string,
  severity: 'error' | 'warn',
  options: Record<string, unknown>,
  sandboxRoot: string,
  vaultById: ReadonlyMap<string, VaultLinkEntry>,
  vaultManifestLoaded: boolean,
  files: readonly LoadedTargetFile[],
  findings: DocCiFinding[],
): Promise<void> {
  const forbidDraftCitation = Boolean(options.forbidDraftCitation)
  const verifyLocalSnapshot = options.verifyLocalSnapshot !== false
  const verifiedSnapshots = new Set<string>()

  for (const f of files) {
    let inFence = false
    for (let i = 0; i < f.lines.length; i += 1) {
      const lineNo = i + 1
      const line = f.lines[i]!
      if (FENCE_RE.test(line)) {
        inFence = !inFence
        continue
      }
      if (inFence) continue

      for (const m of line.matchAll(VAULT_REF_URI_RE)) {
        const uri = m[0]
        const id = m[1]!
        const entry = vaultById.get(id)
        if (!entry) {
          findings.push({
            ruleId,
            rule: 'vault_ref_integrity',
            severity,
            file: f.label,
            line: lineNo,
            matched: uri,
            message: vaultManifestLoaded
              ? `Dangling Vault reference '${uri}': id '${id}' not found in vault-links.json`
              : `Dangling Vault reference '${uri}': vault-links.json is missing`,
            snippet: makeSnippet(line),
          })
          continue
        }
        if (entry.readOnly === false) {
          findings.push({
            ruleId,
            rule: 'vault_ref_integrity',
            severity,
            file: f.label,
            line: lineNo,
            matched: uri,
            message: `Vault link '${id}' must remain readOnly=true to preserve Personal Vault boundary`,
          })
        }
        if (forbidDraftCitation && entry.authority === 'internal_draft') {
          findings.push({
            ruleId,
            rule: 'vault_ref_integrity',
            severity,
            file: f.label,
            line: lineNo,
            matched: uri,
            message: `Vault reference '${uri}' (${entry.title}) is an unissued internal_draft and cannot be cited as official basis`,
            snippet: makeSnippet(line),
          })
        }
        if (verifyLocalSnapshot && entry.localSnapshotPath && !verifiedSnapshots.has(entry.id)) {
          verifiedSnapshots.add(entry.id)
          const { cleanRel, absPath } = await resolveSafeSandboxFile(
            sandboxRoot,
            entry.localSnapshotPath,
          )
          try {
            const st = await lstat(absPath)
            if (st.isSymbolicLink() || !(await isPathSafelyInsideRoot(sandboxRoot, absPath))) {
              findings.push({
                ruleId,
                rule: 'vault_ref_integrity',
                severity,
                file: f.label,
                line: lineNo,
                matched: cleanRel,
                message: `Vault link '${id}' localSnapshotPath '${cleanRel}' is an unsafe symlink or escapes sandbox`,
              })
            } else if (entry.sha256) {
              const actualSha = createHash('sha256').update(await readFile(absPath)).digest('hex')
              if (actualSha !== entry.sha256) {
                findings.push({
                  ruleId,
                  rule: 'vault_ref_integrity',
                  severity,
                  file: f.label,
                  line: lineNo,
                  matched: cleanRel,
                  message: `Vault snapshot '${cleanRel}' SHA-256 mismatch (expected ${entry.sha256.slice(0, 12)}, got ${actualSha.slice(0, 12)})`,
                })
              }
            }
          } catch {
            findings.push({
              ruleId,
              rule: 'vault_ref_integrity',
              severity,
              file: f.label,
              line: lineNo,
              matched: cleanRel,
              message: `Vault link '${id}' localSnapshotPath '${cleanRel}' does not exist`,
            })
          }
        }
      }
    }
  }
}

export async function runAudiencePersonaCheck(
  ruleId: string,
  severity: 'error' | 'warn',
  options: Record<string, unknown>,
  sandboxRoot: string,
  projectPersona: AudiencePersonaCard | undefined,
  projectPersonaPath: string | undefined,
  configPersonaPath: string | undefined,
  files: readonly LoadedTargetFile[],
  findings: DocCiFinding[],
): Promise<void> {
  const requirePersonaCard = options.requirePersonaCard !== false
  const enforceForbiddenTerms = options.enforceForbiddenTerms !== false
  const enforceRequiredKeywords = options.enforceRequiredKeywords !== false
  const requireRedLines = Boolean(options.requireRedLines)

  const resolved = await resolveAudiencePersona({
    sandboxRoot,
    inlinePersona: options.persona,
    personaPath:
      typeof options.personaPath === 'string' && options.personaPath.trim()
        ? options.personaPath.trim()
        : configPersonaPath,
    projectConfigPersona: projectPersona,
    projectConfigPersonaPath: projectPersonaPath,
  })

  const anchorFile = files[0]?.label ?? '(project)'
  if (!resolved.card || !resolved.card.targetAudience?.trim()) {
    if (requirePersonaCard) {
      findings.push({
        ruleId,
        rule: 'audience_persona_check',
        severity,
        file: anchorFile,
        line: 1,
        message:
          'Audience & Evaluator Persona card (目标群体洞悉卡) is missing or lacks targetAudience; define audiencePersona in doc-project.json or personaPath before final delivery',
      })
    }
    return
  }

  const card = resolved.card
  const hasEvaluatorsOrCriteria =
    (card.evaluators?.length ?? 0) > 0 || (card.decisionCriteria?.length ?? 0) > 0
  if (requirePersonaCard && !hasEvaluatorsOrCriteria) {
    findings.push({
      ruleId,
      rule: 'audience_persona_check',
      severity,
      file: resolved.source ?? anchorFile,
      line: 1,
      message:
        'Audience Persona card should declare at least one evaluator or decisionCriteria item so review criteria stay objective',
    })
  }
  if (requireRedLines && (card.redLines?.length ?? 0) === 0) {
    findings.push({
      ruleId,
      rule: 'audience_persona_check',
      severity,
      file: resolved.source ?? anchorFile,
      line: 1,
      message: 'Audience Persona card is missing required business redLines',
    })
  }

  const allowedSet = new Set((card.allowedTerms ?? []).map((t) => t.trim()).filter(Boolean))
  if (enforceForbiddenTerms && (card.forbiddenTerms?.length ?? 0) > 0) {
    const terms = (card.forbiddenTerms ?? [])
      .map((t) => t.trim())
      .filter((t) => t && !allowedSet.has(t))
    for (const f of files) {
      let inFence = false
      for (let i = 0; i < f.lines.length; i += 1) {
        const line = f.lines[i]!
        if (FENCE_RE.test(line)) {
          inFence = !inFence
          continue
        }
        if (inFence) continue
        for (const term of terms) {
          if (line.includes(term)) {
            findings.push({
              ruleId,
              rule: 'audience_persona_check',
              severity,
              file: f.label,
              line: i + 1,
              matched: term,
              message: `Audience Persona (${card.name ?? card.targetAudience}) disallows term '${term}'`,
              snippet: makeSnippet(line),
            })
          }
        }
      }
    }
  }

  if (enforceRequiredKeywords && (card.requiredFocusKeywords?.length ?? 0) > 0 && files.length > 0) {
    const combinedText = files.map((f) => f.content).join('\n').toLowerCase()
    for (const kw of card.requiredFocusKeywords ?? []) {
      const clean = kw.trim()
      if (!clean) continue
      if (!combinedText.includes(clean.toLowerCase())) {
        findings.push({
          ruleId,
          rule: 'audience_persona_check',
          severity,
          file: anchorFile,
          line: 1,
          matched: clean,
          message: `Deliverables do not address Audience Persona required focus keyword '${clean}'`,
        })
      }
    }
  }
}

export function runCustomRegex(
  ruleId: string,
  severity: 'error' | 'warn',
  options: Record<string, unknown>,
  files: readonly LoadedTargetFile[],
  findings: DocCiFinding[],
): void {
  const pattern = typeof options.pattern === 'string' ? options.pattern : ''
  if (!pattern) {
    findings.push({
      ruleId,
      rule: 'config-error',
      severity: 'error',
      file: '(config)',
      line: 1,
      message: `custom_regex rule '${ruleId}' requires a non-empty 'pattern' string`,
    })
    return
  }
  const flags = typeof options.flags === 'string' ? options.flags : ''
  const mode = options.mode === 'require' ? 'require' : 'forbid'
  const customMessage =
    typeof options.message === 'string' && options.message.trim()
      ? options.message.trim()
      : mode === 'require'
        ? `Required pattern /${pattern}/${flags} was not found`
        : `Forbidden pattern /${pattern}/${flags} matched`

  let re: RegExp
  try {
    re = new RegExp(pattern, flags.includes('g') ? flags : `${flags}g`)
  } catch (err) {
    findings.push({
      ruleId,
      rule: 'config-error',
      severity: 'error',
      file: '(config)',
      line: 1,
      message: `Invalid regex in custom_regex rule '${ruleId}': ${err instanceof Error ? err.message : String(err)}`,
    })
    return
  }

  let fileFilter: RegExp | null = null
  if (typeof options.filePattern === 'string' && options.filePattern.trim()) {
    try {
      fileFilter = new RegExp(options.filePattern.trim())
    } catch {
      fileFilter = null
    }
  }

  const scopedFiles = fileFilter ? files.filter((f) => fileFilter!.test(f.label)) : files
  if (mode === 'require') {
    const anyMatched = scopedFiles.some((f) => {
      re.lastIndex = 0
      return re.test(f.content)
    })
    if (!anyMatched && scopedFiles.length > 0) {
      findings.push({
        ruleId,
        rule: 'custom_regex',
        severity,
        file: scopedFiles[0]!.label,
        line: 1,
        matched: pattern,
        message: customMessage,
      })
    }
    return
  }

  for (const f of scopedFiles) {
    let inFence = false
    for (let i = 0; i < f.lines.length; i += 1) {
      const line = f.lines[i]!
      if (FENCE_RE.test(line)) {
        inFence = !inFence
        continue
      }
      if (inFence) continue
      re.lastIndex = 0
      const m = re.exec(line)
      if (m) {
        findings.push({
          ruleId,
          rule: 'custom_regex',
          severity,
          file: f.label,
          line: i + 1,
          matched: m[0],
          message: customMessage,
          snippet: makeSnippet(line),
        })
      }
    }
  }
}
