// Pure Policy & Audience Rules for the Shared Document CI Core:
//   - `audience_persona_check`
//   - `custom_regex`
// ZERO Node-FS / Node-only dependencies — adapters pre-load Persona cards as pure inputs.
import {
  AudiencePersonaCardSchema,
  type AudiencePersonaCard,
  type DocCiFinding,
  type DocCiResolvedPersona,
} from './types.ts'
import { docCiMessages as msg } from './messages.ts'
import {
  FENCE_RE,
  makeSnippet,
  pushDocCiFinding,
  type DocCiRuleContext,
  type NormalizedDocCiDocument,
} from './shared.ts'

export function runAudiencePersonaCheck(
  ruleId: string,
  severity: 'error' | 'warn',
  options: Record<string, unknown>,
  resolvedPersona: Partial<AudiencePersonaCard> | null,
  personaSource: string | null,
  personaByPath: ReadonlyMap<string, DocCiResolvedPersona> | undefined,
  files: readonly NormalizedDocCiDocument[],
  findings: DocCiFinding[],
  ctx: DocCiRuleContext = { locale: 'en', includeSuggestions: false },
): void {
  const requirePersonaCard = options.requirePersonaCard !== false
  const enforceForbiddenTerms = options.enforceForbiddenTerms !== false
  const enforceRequiredKeywords = options.enforceRequiredKeywords !== false
  const requireRedLines = Boolean(options.requireRedLines)

  let card: Partial<AudiencePersonaCard> | null = resolvedPersona
  let source: string | null = personaSource
  if (options.persona && typeof options.persona === 'object') {
    const parsed = AudiencePersonaCardSchema.partial().safeParse(options.persona)
    if (parsed.success) {
      card = parsed.data
      source = 'inline'
    }
  } else if (typeof options.personaPath === 'string' && options.personaPath.trim()) {
    const byPath = personaByPath?.get(options.personaPath.trim())
    if (byPath) {
      card = byPath.card
      source = byPath.source
    }
  }

  const anchor = files[0]
  const anchorLabel = anchor?.label ?? (ctx.locale === 'zh' ? '(项目)' : '(project)')
  if (!card || !card.targetAudience?.trim()) {
    if (requirePersonaCard) {
      pushDocCiFinding(findings, ctx, {
        ruleId,
        rule: 'audience_persona_check',
        severity,
        file: anchorLabel,
        fileId: anchor?.fileId,
        line: 1,
        ...msg.personaMissing(ctx.locale),
      })
    }
    return
  }

  const hasEvaluatorsOrCriteria =
    (card.evaluators?.length ?? 0) > 0 || (card.decisionCriteria?.length ?? 0) > 0
  if (requirePersonaCard && !hasEvaluatorsOrCriteria) {
    pushDocCiFinding(findings, ctx, {
      ruleId,
      rule: 'audience_persona_check',
      severity,
      file: source ?? anchorLabel,
      fileId: anchor?.fileId !== undefined ? null : undefined,
      line: 1,
      ...msg.personaMissingCriteria(ctx.locale),
    })
  }
  if (requireRedLines && (card.redLines?.length ?? 0) === 0) {
    pushDocCiFinding(findings, ctx, {
      ruleId,
      rule: 'audience_persona_check',
      severity,
      file: source ?? anchorLabel,
      fileId: anchor?.fileId !== undefined ? null : undefined,
      line: 1,
      ...msg.personaMissingRedLines(ctx.locale),
    })
  }

  const allowedSet = new Set((card.allowedTerms ?? []).map((t) => t.trim()).filter(Boolean))
  if (enforceForbiddenTerms && (card.forbiddenTerms?.length ?? 0) > 0) {
    const terms = (card.forbiddenTerms ?? [])
      .map((t) => t.trim())
      .filter((t) => t && !allowedSet.has(t))
    const personaLabel = card.name ?? card.targetAudience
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
            pushDocCiFinding(findings, ctx, {
              ruleId,
              rule: 'audience_persona_check',
              severity,
              file: f.label,
              fileId: f.fileId,
              line: i + 1,
              matched: term,
              ...msg.personaForbiddenTerm(ctx.locale, personaLabel, term),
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
        pushDocCiFinding(findings, ctx, {
          ruleId,
          rule: 'audience_persona_check',
          severity,
          file: anchorLabel,
          fileId: anchor?.fileId,
          line: 1,
          matched: clean,
          ...msg.personaMissingKeyword(ctx.locale, clean),
        })
      }
    }
  }
}

export function runCustomRegex(
  ruleId: string,
  severity: 'error' | 'warn',
  options: Record<string, unknown>,
  files: readonly NormalizedDocCiDocument[],
  findings: DocCiFinding[],
  ctx: DocCiRuleContext = { locale: 'en', includeSuggestions: false },
): void {
  const hasFileIds = files.some((f) => f.fileId !== undefined)
  const configFile = ctx.locale === 'zh' ? '.docci.json' : '(config)'
  const pattern = typeof options.pattern === 'string' ? options.pattern : ''
  if (!pattern) {
    pushDocCiFinding(findings, ctx, {
      ruleId,
      rule: 'config-error',
      severity: 'error',
      file: configFile,
      fileId: hasFileIds ? null : undefined,
      line: 1,
      ...msg.regexMissingPattern(ctx.locale, ruleId),
    })
    return
  }
  const flags = typeof options.flags === 'string' ? options.flags : ''
  const mode = options.mode === 'require' ? 'require' : 'forbid'
  const customMessage =
    typeof options.message === 'string' && options.message.trim()
      ? options.message.trim()
      : msg.regexDefault(ctx.locale, mode, pattern, flags)

  let re: RegExp
  try {
    re = new RegExp(pattern, flags.includes('g') ? flags : `${flags}g`)
  } catch (err) {
    pushDocCiFinding(findings, ctx, {
      ruleId,
      rule: 'config-error',
      severity: 'error',
      file: configFile,
      fileId: hasFileIds ? null : undefined,
      line: 1,
      ...msg.regexInvalid(ctx.locale, ruleId, err instanceof Error ? err.message : String(err)),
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
      pushDocCiFinding(findings, ctx, {
        ruleId,
        rule: 'custom_regex',
        severity,
        file: scopedFiles[0]!.label,
        fileId: scopedFiles[0]!.fileId,
        line: 1,
        matched: pattern,
        message: customMessage,
        suggestion: msg.regexSuggestion(ctx.locale, 'require', pattern, flags),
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
        pushDocCiFinding(findings, ctx, {
          ruleId,
          rule: 'custom_regex',
          severity,
          file: f.label,
          fileId: f.fileId,
          line: i + 1,
          matched: m[0],
          message: customMessage,
          suggestion: msg.regexSuggestion(ctx.locale, 'forbid', m[0]),
          snippet: makeSnippet(line),
        })
      }
    }
  }
}
