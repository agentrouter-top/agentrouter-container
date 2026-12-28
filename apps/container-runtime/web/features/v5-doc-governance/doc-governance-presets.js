// Composable 8-Rule Document CI Catalog Metadata & Starter Packs for XuZhang Studio.
// Zero heavy global blacklists: every rule is opt-in, project-owned, and mirrors `.docci.json`.

export const DOC_CI_RULE_CATALOG = Object.freeze([
  {
    type: 'no_placeholder_tokens',
    defaultId: 'no-placeholder-tokens',
    title: '未替换占位符清理',
    subtitle: '拦截 TODO / TBD / FIXME / {{...}} / [待补充] 等未完成残留',
    defaultSeverity: 'error',
    defaultOptions: { tokens: [] },
  },
  {
    type: 'no_duplicate_blocks',
    defaultId: 'no-duplicate-blocks',
    title: '长文重复段落检测',
    subtitle: '识别单文件内及跨章节的完全重复或高度雷同段落',
    defaultSeverity: 'error',
    defaultOptions: { minChars: 40, similarityThreshold: 0.85, crossFile: true },
  },
  {
    type: 'required_sections',
    defaultId: 'required-sections',
    title: '必备章节结构检查',
    subtitle: '校验交付正文是否包含项目约定的必答章节标题',
    defaultSeverity: 'error',
    defaultOptions: { sections: ['执行摘要', '总体架构', '预算'], matchMode: 'contains', scope: 'any' },
  },
  {
    type: 'terminology_consistency',
    defaultId: 'terminology-consistency',
    title: '术语口径与自定义避讳词',
    subtitle: '按项目术语表检查非标准变体与项目自定义禁用词（支持白名单豁免）',
    defaultSeverity: 'warn',
    defaultOptions: { terms: [], forbiddenTerms: [], allowedTerms: [], enforceCanonical: false },
  },
  {
    type: 'numeric_consistency',
    defaultId: 'numeric-consistency',
    title: '关键指标与数值一致性',
    subtitle: '校验预算、工期、SLA 等核心指标前后口径一致，不与项目基准冲突',
    defaultSeverity: 'error',
    defaultOptions: { facts: {}, autoDetectContradictions: true },
  },
  {
    type: 'vault_ref_integrity',
    defaultId: 'vault-ref-integrity',
    title: '个人空间只读引用校验',
    subtitle: '校验 ref://vault/<id> 引用有效、只读快照完整、不误引内部草稿',
    defaultSeverity: 'error',
    defaultOptions: { forbidDraftCitation: true, verifyLocalSnapshot: true },
  },
  {
    type: 'audience_persona_check',
    defaultId: 'audience-persona-check',
    title: '目标受众洞悉卡合规校验',
    subtitle: '检查目标群体洞悉卡完整度、受众忌讳词与必答核心关键词覆盖',
    defaultSeverity: 'warn',
    defaultOptions: {
      requirePersonaCard: true,
      enforceForbiddenTerms: true,
      enforceRequiredKeywords: true,
      requireRedLines: false,
    },
  },
  {
    type: 'custom_regex',
    defaultId: 'custom-regex-rule',
    title: '自定义正则质检规则',
    subtitle: '按项目自定义禁止或必须包含的正则表达式，无需改动平台代码',
    defaultSeverity: 'warn',
    defaultOptions: {
      pattern: '内部草稿|机密未审',
      mode: 'forbid',
      message: '交付正文不得保留内部草稿字样',
    },
  },
])

export const DOC_CI_STARTER_PACKS = Object.freeze([
  {
    id: 'bid-anti-dup',
    name: '长文标书防重复',
    desc: '阻断占位符、重复段落、数值冲突与悬空引用，适合招投标与大型方案',
    prePublishGate: true,
    rules: [
      { id: 'no-placeholder-tokens', type: 'no_placeholder_tokens', severity: 'error', enabled: true, options: {} },
      {
        id: 'no-duplicate-blocks',
        type: 'no_duplicate_blocks',
        severity: 'error',
        enabled: true,
        options: { minChars: 40, similarityThreshold: 0.85, crossFile: true },
      },
      {
        id: 'required-sections',
        type: 'required_sections',
        severity: 'error',
        enabled: true,
        options: { sections: ['执行摘要', '技术方案', '实施计划'], matchMode: 'contains', scope: 'any' },
      },
      {
        id: 'numeric-consistency',
        type: 'numeric_consistency',
        severity: 'error',
        enabled: true,
        options: { facts: {}, autoDetectContradictions: true },
      },
      {
        id: 'vault-ref-integrity',
        type: 'vault_ref_integrity',
        severity: 'error',
        enabled: true,
        options: { forbidDraftCitation: true, verifyLocalSnapshot: true },
      },
      {
        id: 'audience-persona-check',
        type: 'audience_persona_check',
        severity: 'warn',
        enabled: true,
        options: { requirePersonaCard: true, enforceForbiddenTerms: true, enforceRequiredKeywords: true },
      },
    ],
  },
  {
    id: 'executive-review',
    name: '汇报评审严谨版',
    desc: '围绕目标受众洞悉卡、核心关键词与术语数值一致性严格把关',
    prePublishGate: true,
    rules: [
      { id: 'no-placeholder-tokens', type: 'no_placeholder_tokens', severity: 'error', enabled: true, options: {} },
      {
        id: 'audience-persona-check',
        type: 'audience_persona_check',
        severity: 'error',
        enabled: true,
        options: {
          requirePersonaCard: true,
          enforceForbiddenTerms: true,
          enforceRequiredKeywords: true,
          requireRedLines: true,
        },
      },
      {
        id: 'numeric-consistency',
        type: 'numeric_consistency',
        severity: 'error',
        enabled: true,
        options: { facts: {}, autoDetectContradictions: true },
      },
      {
        id: 'terminology-consistency',
        type: 'terminology_consistency',
        severity: 'error',
        enabled: true,
        options: { terms: [], forbiddenTerms: [], allowedTerms: [] },
      },
      {
        id: 'no-duplicate-blocks',
        type: 'no_duplicate_blocks',
        severity: 'warn',
        enabled: true,
        options: { minChars: 40, similarityThreshold: 0.85, crossFile: true },
      },
    ],
  },
  {
    id: 'lightweight-warn',
    name: '轻量无阻断',
    desc: '全部规则以温和提示运行，不阻断发布，适合早期探索与快速迭代',
    prePublishGate: false,
    rules: [
      { id: 'no-placeholder-tokens', type: 'no_placeholder_tokens', severity: 'warn', enabled: true, options: {} },
      {
        id: 'no-duplicate-blocks',
        type: 'no_duplicate_blocks',
        severity: 'warn',
        enabled: true,
        options: { minChars: 50, similarityThreshold: 0.88, crossFile: true },
      },
      {
        id: 'audience-persona-check',
        type: 'audience_persona_check',
        severity: 'warn',
        enabled: true,
        options: { requirePersonaCard: false, enforceForbiddenTerms: true, enforceRequiredKeywords: true },
      },
    ],
  },
])

export function cloneRuleOptions(options) {
  try {
    return JSON.parse(JSON.stringify(options || {}))
  } catch {
    return {}
  }
}

export function normalizeRulesStateFromDocCi(docCi) {
  const existingRules = Array.isArray(docCi?.rules) ? docCi.rules : []
  const byType = new Map()
  for (const r of existingRules) {
    if (r && typeof r.type === 'string' && !byType.has(r.type)) {
      byType.set(r.type, r)
    }
  }
  return DOC_CI_RULE_CATALOG.map((meta) => {
    const matched = byType.get(meta.type)
    if (matched) {
      return {
        id: matched.id || meta.defaultId,
        type: meta.type,
        severity: matched.severity === 'warn' ? 'warn' : matched.severity === 'off' ? 'off' : 'error',
        enabled: matched.enabled !== false && matched.severity !== 'off',
        options: {
          ...cloneRuleOptions(meta.defaultOptions),
          ...cloneRuleOptions(matched.options),
        },
      }
    }
    return {
      id: meta.defaultId,
      type: meta.type,
      severity: meta.defaultSeverity,
      enabled: false,
      options: cloneRuleOptions(meta.defaultOptions),
    }
  })
}

export function parseCsvOrLines(raw) {
  return String(raw || '')
    .split(/[\r\n,，、;；]+/)
    .map((s) => s.trim())
    .filter(Boolean)
}

export function parseLinesOnly(raw) {
  return String(raw || '')
    .split(/[\r\n]+/)
    .map((s) => s.trim())
    .filter(Boolean)
}

export function formatTermMappings(terms) {
  if (!Array.isArray(terms)) return ''
  return terms
    .map((t) => {
      if (!t || typeof t !== 'object' || !t.canonical) return ''
      const vars = Array.isArray(t.forbiddenVariants) ? t.forbiddenVariants : []
      return vars.length > 0 ? `${t.canonical}: ${vars.join(', ')}` : String(t.canonical)
    })
    .filter(Boolean)
    .join('\n')
}

export function parseTermMappings(raw) {
  const lines = parseLinesOnly(raw)
  const out = []
  for (const line of lines) {
    const idx = line.search(/[:：]/)
    if (idx <= 0) {
      out.push({ canonical: line, forbiddenVariants: [] })
      continue
    }
    const canonical = line.slice(0, idx).trim()
    const variants = parseCsvOrLines(line.slice(idx + 1))
    if (canonical) out.push({ canonical, forbiddenVariants: variants })
  }
  return out
}

export function formatKeyValueMap(facts) {
  if (!facts || typeof facts !== 'object') return ''
  return Object.entries(facts)
    .map(([k, v]) => `${k}: ${String(v)}`)
    .join('\n')
}

export function parseKeyValueMap(raw) {
  const out = {}
  for (const line of parseLinesOnly(raw)) {
    const idx = line.search(/[:：=]/)
    if (idx <= 0) continue
    const key = line.slice(0, idx).trim()
    const val = line.slice(idx + 1).trim()
    if (key && val) out[key] = val
  }
  return out
}

export function deriveDocGovernancePillStatus(snapshot) {
  if (!snapshot) {
    return { tone: 'neutral', label: '文档质检', shortLabel: '待配置' }
  }
  const run = snapshot.lastCiRun
  if (run) {
    const errors = Number(run.errorCount ?? run.summary?.errors ?? 0) || 0
    const warnings = Number(run.warnCount ?? run.summary?.warnings ?? 0) || 0
    if (errors > 0) {
      return { tone: 'error', label: `${errors} 项阻断`, shortLabel: `${errors} 项阻断` }
    }
    if (warnings > 0) {
      return { tone: 'warn', label: `${warnings} 项告警`, shortLabel: `${warnings} 项告警` }
    }
    return { tone: 'pass', label: '质检通过', shortLabel: '质检通过' }
  }
  if (snapshot.configured?.docCi || snapshot.configured?.audiencePersona) {
    return { tone: 'indigo', label: '质检已配置', shortLabel: '已配置' }
  }
  return { tone: 'neutral', label: '质检待配置', shortLabel: '待配置' }
}
