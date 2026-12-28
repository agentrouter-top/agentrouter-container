// Pure-DOM Renderers for the 3 Tabs of XuZhang Studio Document Governance Drawer:
//   - Tab 1: 目标受众洞悉卡 (Audience & Evaluator Persona + Personal Space Template Import/Save)
//   - Tab 2: 项目 CI 规则 (.docci.json Visual 8-Rule Composer + 3 Starter Packs)
//   - Tab 3: 质检报告 & 个人空间引用 (One-Click Run CI + Clickable Findings + Read-Only Vault Links)
// Zero innerHTML, zero native dialogs, zero forbidden terminology.

import { clearEl, h } from '../v5-shell/dom-utils.js'
import {
  DOC_CI_RULE_CATALOG,
  DOC_CI_STARTER_PACKS,
  formatKeyValueMap,
  formatTermMappings,
  parseCsvOrLines,
  parseKeyValueMap,
  parseLinesOnly,
  parseTermMappings,
} from './doc-governance-presets.js'

function createLabeledField(d, { id, label, hint = '', control }) {
  return h('div', { class: 'v5-dg-field' }, [
    h('label', { class: 'v5-dg-label', for: id, text: label }, [], d),
    control,
    hint ? h('p', { class: 'v5-dg-hint', text: hint }, [], d) : null,
  ], d)
}

function createTextInput(d, { id, value = '', placeholder = '', onInput }) {
  const el = h('input', {
    id,
    type: 'text',
    class: 'v5-dg-input',
    placeholder,
    on: { input: (e) => onInput(e.target?.value ?? '') },
  }, [], d)
  el.value = String(value || '')
  return el
}

function createTextArea(d, { id, value = '', placeholder = '', rows = 3, onInput }) {
  const el = h('textarea', {
    id,
    class: 'v5-dg-textarea',
    rows: String(rows),
    placeholder,
    on: { input: (e) => onInput(e.target?.value ?? '') },
  }, [], d)
  el.value = String(value || '')
  return el
}

function createCheckItem(d, { id, label, checked, onChange }) {
  const box = h('input', {
    id,
    type: 'checkbox',
    class: 'v5-dg-checkbox',
    on: { change: (e) => onChange(Boolean(e.target?.checked)) },
  }, [], d)
  box.checked = Boolean(checked)
  return h('label', { class: 'v5-dg-check-label', for: id }, [
    box,
    h('span', { text: label }, [], d),
  ], d)
}

// ---- Tab 1: 目标受众洞悉卡 (Audience Persona) ------------------------------------------------------------

export function renderAudiencePersonaTab(container, {
  doc: d,
  draftPersona,
  vaultTemplates,
  vaultPickerOpen,
  vaultBusy,
  onToggleVaultPicker,
  onApplyVaultTemplate,
  onDeleteVaultTemplate,
  onSaveToVault,
  onChangePersona,
  onClearPersona,
}) {
  clearEl(container)
  const p = draftPersona

  const toolbar = h('div', { class: 'v5-dg-subbar' }, [
    h('div', { class: 'v5-dg-subbar-copy' }, [
      h('strong', { class: 'v5-dg-subbar-title', text: '先锚定阅读者与审批者，再生成与评审成稿' }, [], d),
      h('span', {
        class: 'v5-dg-subbar-desc',
        text: '洞悉卡将同步写入项目配置，并可复用到后续任意新项目',
      }, [], d),
    ], d),
    h('div', { class: 'v5-dg-subbar-actions' }, [
      h('button', {
        id: 'v5-dg-btn-import-vault',
        type: 'button',
        class: `v5-dg-btn v5-dg-btn-ghost${vaultPickerOpen ? ' is-active' : ''}`,
        disabled: vaultBusy,
        text: vaultPickerOpen ? '收起个人空间模板' : '从个人空间导入模板',
        on: { click: () => onToggleVaultPicker() },
      }, [], d),
      h('button', {
        id: 'v5-dg-btn-save-vault',
        type: 'button',
        class: 'v5-dg-btn v5-dg-btn-secondary',
        disabled: vaultBusy,
        text: vaultBusy ? '保存中…' : '保存到个人空间复用',
        on: { click: () => onSaveToVault() },
      }, [], d),
    ], d),
  ], d)
  container.appendChild(toolbar)

  if (vaultPickerOpen) {
    const listWrap = h('div', { id: 'v5-dg-vault-picker', class: 'v5-dg-vault-picker' }, [], d)
    if (!Array.isArray(vaultTemplates) || vaultTemplates.length === 0) {
      listWrap.appendChild(
        h('div', {
          class: 'v5-dg-empty-inline',
          text: '个人空间暂未保存目标受众洞悉模板。填好下方画像后点击「保存到个人空间复用」即可沉淀为跨项目模板。',
        }, [], d),
      )
    } else {
      for (const tpl of vaultTemplates) {
        listWrap.appendChild(
          h('div', { class: 'v5-dg-vault-tpl-row', dataset: { templateId: tpl.id } }, [
            h('div', { class: 'v5-dg-vault-tpl-meta' }, [
              h('div', { class: 'v5-dg-vault-tpl-title', text: tpl.title }, [], d),
              h('div', {
                class: 'v5-dg-vault-tpl-sub',
                text: tpl.summary || tpl.persona?.targetAudience || '',
              }, [], d),
            ], d),
            h('div', { class: 'v5-dg-vault-tpl-ops' }, [
              h('button', {
                type: 'button',
                class: 'v5-dg-btn v5-dg-btn-primary is-sm',
                dataset: { applyTemplateId: tpl.id },
                text: '一键套用',
                on: { click: () => onApplyVaultTemplate(tpl) },
              }, [], d),
              h('button', {
                type: 'button',
                class: 'v5-dg-btn v5-dg-btn-ghost is-sm',
                dataset: { deleteTemplateId: tpl.id },
                text: '删除',
                on: { click: () => onDeleteVaultTemplate(tpl) },
              }, [], d),
            ], d),
          ], d),
        )
      }
    }
    container.appendChild(listWrap)
  }

  const grid = h('div', { class: 'v5-dg-form-grid' }, [
    createLabeledField(d, {
      id: 'v5-dg-persona-name',
      label: '洞悉卡名称',
      control: createTextInput(d, {
        id: 'v5-dg-persona-name',
        value: p.name,
        placeholder: '如：政企评标专家组 / 集团投委会审批人',
        onInput: (val) => onChangePersona({ name: val }),
      }),
    }),
    createLabeledField(d, {
      id: 'v5-dg-persona-tone',
      label: '偏好风格与语气',
      control: createTextInput(d, {
        id: 'v5-dg-persona-tone',
        value: p.tone,
        placeholder: '如：务实克制、数据支撑、结论先行、零空泛口号',
        onInput: (val) => onChangePersona({ tone: val }),
      }),
    }),
  ], d)

  const fullStack = h('div', { class: 'v5-dg-form-stack' }, [
    grid,
    createLabeledField(d, {
      id: 'v5-dg-persona-audience',
      label: '目标受众 / 核心阅读者（必填）',
      control: createTextArea(d, {
        id: 'v5-dg-persona-audience',
        value: p.targetAudience,
        rows: 2,
        placeholder: '如：省级国企信息部负责人与外部评标技术专家，高度关注合规边界与可量化 SLA',
        onInput: (val) => onChangePersona({ targetAudience: val }),
      }),
    }),
    h('div', { class: 'v5-dg-form-grid' }, [
      createLabeledField(d, {
        id: 'v5-dg-persona-evaluators',
        label: '关键审批 / 评审角色',
        hint: '用逗号或换行分隔',
        control: createTextArea(d, {
          id: 'v5-dg-persona-evaluators',
          value: (p.evaluators || []).join('，'),
          rows: 2,
          placeholder: '技术评审组长，财务合规审核员，信息安全主管',
          onInput: (val) => onChangePersona({ evaluators: parseCsvOrLines(val) }),
        }),
      }),
      createLabeledField(d, {
        id: 'v5-dg-persona-keywords',
        label: '必答核心关键词',
        hint: '质检将核验交付正文是否覆盖以下焦点词',
        control: createTextArea(d, {
          id: 'v5-dg-persona-keywords',
          value: (p.requiredFocusKeywords || []).join('，'),
          rows: 2,
          placeholder: 'SLA，预算闭环，合规，里程碑',
          onInput: (val) => onChangePersona({ requiredFocusKeywords: parseCsvOrLines(val) }),
        }),
      }),
    ], d),
    h('div', { class: 'v5-dg-form-grid' }, [
      createLabeledField(d, {
        id: 'v5-dg-persona-criteria',
        label: '核心决策与评审标准',
        hint: '每行一条标准',
        control: createTextArea(d, {
          id: 'v5-dg-persona-criteria',
          value: (p.decisionCriteria || []).join('\n'),
          rows: 3,
          placeholder: '合规性零瑕疵\n可量化运维 SLA 指标\n预算明细前后闭环',
          onInput: (val) => onChangePersona({ decisionCriteria: parseLinesOnly(val) }),
        }),
      }),
      createLabeledField(d, {
        id: 'v5-dg-persona-redlines',
        label: '业务红线与底线',
        hint: '每行一条红线',
        control: createTextArea(d, {
          id: 'v5-dg-persona-redlines',
          value: (p.redLines || []).join('\n'),
          rows: 3,
          placeholder: '不得引用未正式发布内部草稿\n不得出现未核实的竞品贬损',
          onInput: (val) => onChangePersona({ redLines: parseLinesOnly(val) }),
        }),
      }),
    ], d),
    h('div', { class: 'v5-dg-form-grid' }, [
      createLabeledField(d, {
        id: 'v5-dg-persona-forbidden',
        label: '受众忌讳词 / 空泛套话',
        hint: '逗号或换行分隔；仅针对本项目生效，不做全平台一刀切',
        control: createTextArea(d, {
          id: 'v5-dg-persona-forbidden',
          value: (p.forbiddenTerms || []).join('，'),
          rows: 2,
          placeholder: '赋能，抓手，闭环生态',
          onInput: (val) => onChangePersona({ forbiddenTerms: parseCsvOrLines(val) }),
        }),
      }),
      createLabeledField(d, {
        id: 'v5-dg-persona-structure',
        label: '结构与排版偏好',
        hint: '每行一条偏好',
        control: createTextArea(d, {
          id: 'v5-dg-persona-structure',
          value: (p.structurePreferences || []).join('\n'),
          rows: 2,
          placeholder: '每章开头先给核心结论摘要表\n关键指标注明数据来源',
          onInput: (val) => onChangePersona({ structurePreferences: parseLinesOnly(val) }),
        }),
      }),
    ], d),
    p.targetAudience
      ? h('div', { class: 'v5-dg-inline-foot' }, [
          h('button', {
            type: 'button',
            class: 'v5-dg-text-link is-danger',
            text: '清空当前洞悉卡',
            on: { click: () => onClearPersona() },
          }, [], d),
        ], d)
      : null,
  ], d)

  container.appendChild(fullStack)
}

// ---- Tab 2: 项目 CI 规则 (.docci.json) -------------------------------------------------------------------

function renderRuleOptionsEditor(d, rule, onUpdateOptions) {
  const opts = rule.options || {}
  switch (rule.type) {
    case 'no_duplicate_blocks': {
      const simInput = h('input', {
        id: `v5-dg-opt-${rule.type}-sim`,
        type: 'number',
        class: 'v5-dg-input is-compact',
        step: '0.05',
        min: '0.5',
        max: '1',
        on: {
          input: (e) => {
            const n = Number(e.target?.value)
            if (Number.isFinite(n) && n >= 0.5 && n <= 1) onUpdateOptions({ similarityThreshold: n })
          },
        },
      }, [], d)
      simInput.value = String(opts.similarityThreshold ?? 0.85)
      const minInput = h('input', {
        id: `v5-dg-opt-${rule.type}-min`,
        type: 'number',
        class: 'v5-dg-input is-compact',
        min: '10',
        max: '500',
        on: {
          input: (e) => {
            const n = Math.floor(Number(e.target?.value))
            if (Number.isFinite(n) && n >= 10) onUpdateOptions({ minChars: n })
          },
        },
      }, [], d)
      minInput.value = String(opts.minChars ?? 40)
      return h('div', { class: 'v5-dg-rule-opts-row' }, [
        h('label', { class: 'v5-dg-inline-kv' }, [
          h('span', { text: '相似度阈值' }, [], d),
          simInput,
        ], d),
        h('label', { class: 'v5-dg-inline-kv' }, [
          h('span', { text: '最小字数' }, [], d),
          minInput,
        ], d),
        createCheckItem(d, {
          id: `v5-dg-opt-${rule.type}-cross`,
          label: '跨文档查重',
          checked: opts.crossFile !== false,
          onChange: (val) => onUpdateOptions({ crossFile: val }),
        }),
      ], d)
    }

    case 'required_sections':
      return h('div', { class: 'v5-dg-rule-opts-col' }, [
        createTextInput(d, {
          id: `v5-dg-opt-${rule.type}-sections`,
          value: Array.isArray(opts.sections) ? opts.sections.join('，') : '',
          placeholder: '必填章节标题关键词（逗号分隔，如：执行摘要，总体架构，预算）',
          onInput: (val) => onUpdateOptions({ sections: parseCsvOrLines(val) }),
        }),
      ], d)

    case 'terminology_consistency':
      return h('div', { class: 'v5-dg-rule-opts-col' }, [
        h('div', { class: 'v5-dg-form-grid' }, [
          createTextInput(d, {
            id: `v5-dg-opt-${rule.type}-forbid`,
            value: Array.isArray(opts.forbiddenTerms) ? opts.forbiddenTerms.join('，') : '',
            placeholder: '项目自定义禁用词（逗号分隔）',
            onInput: (val) => onUpdateOptions({ forbiddenTerms: parseCsvOrLines(val) }),
          }),
          createTextInput(d, {
            id: `v5-dg-opt-${rule.type}-allow`,
            value: Array.isArray(opts.allowedTerms) ? opts.allowedTerms.join('，') : '',
            placeholder: '允许词白名单（豁免正当专业词）',
            onInput: (val) => onUpdateOptions({ allowedTerms: parseCsvOrLines(val) }),
          }),
        ], d),
        createTextArea(d, {
          id: `v5-dg-opt-${rule.type}-terms`,
          value: formatTermMappings(opts.terms),
          rows: 2,
          placeholder: '术语规范映射（每行一条：标准术语: 非标变体1, 非标变体2）',
          onInput: (val) => onUpdateOptions({ terms: parseTermMappings(val) }),
        }),
      ], d)

    case 'numeric_consistency':
      return h('div', { class: 'v5-dg-rule-opts-col' }, [
        createCheckItem(d, {
          id: `v5-dg-opt-${rule.type}-auto`,
          label: '自动检测同一指标跨章节数值冲突',
          checked: opts.autoDetectContradictions !== false,
          onChange: (val) => onUpdateOptions({ autoDetectContradictions: val }),
        }),
        createTextArea(d, {
          id: `v5-dg-opt-${rule.type}-facts`,
          value: formatKeyValueMap(opts.facts),
          rows: 2,
          placeholder: '基准指标事实（每行一条，如：预算上限: 480万元）',
          onInput: (val) => onUpdateOptions({ facts: parseKeyValueMap(val) }),
        }),
      ], d)

    case 'no_placeholder_tokens':
      return h('div', { class: 'v5-dg-rule-opts-col' }, [
        createTextInput(d, {
          id: `v5-dg-opt-${rule.type}-tokens`,
          value: Array.isArray(opts.tokens) ? opts.tokens.join('，') : '',
          placeholder: '额外自定义占位符（默认已内置 TODO / TBD / FIXME / {{...}} / [待补充]）',
          onInput: (val) => onUpdateOptions({ tokens: parseCsvOrLines(val) }),
        }),
      ], d)

    case 'vault_ref_integrity':
      return h('div', { class: 'v5-dg-rule-opts-row' }, [
        createCheckItem(d, {
          id: `v5-dg-opt-${rule.type}-draft`,
          label: '禁止引用内部草稿（internal_draft）作为正式依据',
          checked: Boolean(opts.forbidDraftCitation),
          onChange: (val) => onUpdateOptions({ forbidDraftCitation: val }),
        }),
        createCheckItem(d, {
          id: `v5-dg-opt-${rule.type}-snap`,
          label: '核验本地快照完整性',
          checked: opts.verifyLocalSnapshot !== false,
          onChange: (val) => onUpdateOptions({ verifyLocalSnapshot: val }),
        }),
      ], d)

    case 'audience_persona_check':
      return h('div', { class: 'v5-dg-rule-opts-row' }, [
        createCheckItem(d, {
          id: `v5-dg-opt-${rule.type}-req`,
          label: '要求已配置洞悉卡',
          checked: opts.requirePersonaCard !== false,
          onChange: (val) => onUpdateOptions({ requirePersonaCard: val }),
        }),
        createCheckItem(d, {
          id: `v5-dg-opt-${rule.type}-forbid`,
          label: '校验受众忌讳词',
          checked: opts.enforceForbiddenTerms !== false,
          onChange: (val) => onUpdateOptions({ enforceForbiddenTerms: val }),
        }),
        createCheckItem(d, {
          id: `v5-dg-opt-${rule.type}-kw`,
          label: '校验核心关键词',
          checked: opts.enforceRequiredKeywords !== false,
          onChange: (val) => onUpdateOptions({ enforceRequiredKeywords: val }),
        }),
        createCheckItem(d, {
          id: `v5-dg-opt-${rule.type}-red`,
          label: '必须声明业务红线',
          checked: Boolean(opts.requireRedLines),
          onChange: (val) => onUpdateOptions({ requireRedLines: val }),
        }),
      ], d)

    case 'custom_regex': {
      const modeSel = h('select', {
        id: `v5-dg-opt-${rule.type}-mode`,
        class: 'v5-dg-select',
        on: { change: (e) => onUpdateOptions({ mode: e.target?.value === 'require' ? 'require' : 'forbid' }) },
      }, [
        h('option', { value: 'forbid', text: '禁止命中 (forbid)' }, [], d),
        h('option', { value: 'require', text: '必须包含 (require)' }, [], d),
      ], d)
      modeSel.value = opts.mode === 'require' ? 'require' : 'forbid'
      return h('div', { class: 'v5-dg-rule-opts-col' }, [
        h('div', { class: 'v5-dg-form-grid' }, [
          createTextInput(d, {
            id: `v5-dg-opt-${rule.type}-pattern`,
            value: typeof opts.pattern === 'string' ? opts.pattern : '',
            placeholder: '正则表达式，如：内部草稿|机密未审',
            onInput: (val) => onUpdateOptions({ pattern: val }),
          }),
          modeSel,
        ], d),
        createTextInput(d, {
          id: `v5-dg-opt-${rule.type}-msg`,
          value: typeof opts.message === 'string' ? opts.message : '',
          placeholder: '命中后的提示文案',
          onInput: (val) => onUpdateOptions({ message: val }),
        }),
      ], d)
    }
    default:
      return null
  }
}

export function renderCiRulesTab(container, {
  doc: d,
  prePublishGate,
  targets,
  availableDocuments,
  rules,
  onTogglePrePublishGate,
  onChangeTargets,
  onApplyStarterPack,
  onToggleRule,
  onChangeRuleSeverity,
  onUpdateRuleOptions,
}) {
  clearEl(container)

  const presetRow = h('div', { class: 'v5-dg-presets-box' }, [
    h('div', { class: 'v5-dg-section-label', text: '场景规则包（一键套用）' }, [], d),
    h('div', { class: 'v5-dg-preset-grid' }, DOC_CI_STARTER_PACKS.map((pack) =>
      h('button', {
        type: 'button',
        class: 'v5-dg-preset-card',
        dataset: { starterPack: pack.id },
        on: { click: () => onApplyStarterPack(pack) },
      }, [
        h('span', { class: 'v5-dg-preset-name', text: pack.name }, [], d),
        h('span', { class: 'v5-dg-preset-desc', text: pack.desc }, [], d),
      ], d),
    ), d),
  ], d)

  const gateBar = h('div', { class: 'v5-dg-gate-row' }, [
    createCheckItem(d, {
      id: 'v5-dg-pre-publish-gate',
      label: '开启交付前自动门禁（存在「阻断发布」级别问题时拦截终稿发布）',
      checked: prePublishGate,
      onChange: (val) => onTogglePrePublishGate(val),
    }),
  ], d)

  const targetField = createLabeledField(d, {
    id: 'v5-dg-ci-targets',
    label: '检查目标文档（留空默认自动扫描项目交付文档）',
    hint: availableDocuments?.length
      ? `当前可选文档：${availableDocuments.slice(0, 4).map((x) => x.path).join('、')}`
      : '支持填写相对路径，多个路径用逗号或换行分隔',
    control: createTextInput(d, {
      id: 'v5-dg-ci-targets',
      value: (targets || []).join('，'),
      placeholder: '留空自动扫描 deliverables/ 下所有 Markdown/文本文档',
      onInput: (val) => onChangeTargets(parseCsvOrLines(val)),
    }),
  })

  const ruleList = h('div', { class: 'v5-dg-rule-list' }, [], d)
  for (const meta of DOC_CI_RULE_CATALOG) {
    const rule = rules.find((r) => r.type === meta.type) || {
      id: meta.defaultId,
      type: meta.type,
      severity: meta.defaultSeverity,
      enabled: false,
      options: meta.defaultOptions,
    }
    const toggleBox = h('input', {
      id: `v5-dg-rule-toggle-${meta.type}`,
      type: 'checkbox',
      class: 'v5-dg-checkbox',
      dataset: { ruleToggle: meta.type },
      on: { change: (e) => onToggleRule(meta.type, Boolean(e.target?.checked)) },
    }, [], d)
    toggleBox.checked = Boolean(rule.enabled)

    const sevSel = h('select', {
      id: `v5-dg-rule-sev-${meta.type}`,
      class: 'v5-dg-select is-sev',
      dataset: { ruleSeverity: meta.type },
      disabled: !rule.enabled,
      on: { change: (e) => onChangeRuleSeverity(meta.type, e.target?.value === 'warn' ? 'warn' : 'error') },
    }, [
      h('option', { value: 'error', text: '阻断发布 (error)' }, [], d),
      h('option', { value: 'warn', text: '仅提示 (warn)' }, [], d),
    ], d)
    sevSel.value = rule.severity === 'warn' ? 'warn' : 'error'

    const card = h('section', {
      class: `v5-dg-rule-card${rule.enabled ? ' is-enabled' : ''}`,
      dataset: { ruleType: meta.type },
    }, [
      h('div', { class: 'v5-dg-rule-head' }, [
        h('label', { class: 'v5-dg-rule-title-wrap', for: `v5-dg-rule-toggle-${meta.type}` }, [
          toggleBox,
          h('span', { class: 'v5-dg-rule-copy' }, [
            h('span', { class: 'v5-dg-rule-name', text: meta.title }, [], d),
            h('span', { class: 'v5-dg-rule-sub', text: meta.subtitle }, [], d),
          ], d),
        ], d),
        sevSel,
      ], d),
      rule.enabled
        ? h('div', { class: 'v5-dg-rule-body' }, [
            renderRuleOptionsEditor(d, rule, (patch) => onUpdateRuleOptions(meta.type, patch)),
          ], d)
        : null,
    ], d)

    ruleList.appendChild(card)
  }

  container.appendChild(presetRow)
  container.appendChild(gateBar)
  container.appendChild(targetField)
  container.appendChild(ruleList)
}

// ---- Tab 3: 质检报告 & 个人空间引用 (Report & Vault Links) ------------------------------------------------

const AUTHORITY_LABELS = {
  official_issued: { text: '正式发布', cls: 'is-pass' },
  reference_only: { text: '仅供参考', cls: 'is-info' },
  internal_draft: { text: '内部草稿', cls: 'is-warn' },
}

export function renderReportAndVaultTab(container, {
  doc: d,
  lastCiRun,
  vaultLinks,
  runningCi,
  onRunCi,
  onJumpToFinding,
}) {
  clearEl(container)

  const run = lastCiRun
  const errors = Number(run?.errorCount ?? run?.summary?.errors ?? 0) || 0
  const warnings = Number(run?.warnCount ?? run?.summary?.warnings ?? 0) || 0
  const statusTone = !run ? 'neutral' : errors > 0 ? 'error' : warnings > 0 ? 'warn' : 'pass'
  const statusHeadline = !run
    ? '尚未运行项目文档 CI 质检'
    : errors > 0
      ? `发现 ${errors} 项阻断问题，${warnings} 项告警提示`
      : warnings > 0
        ? `无阻断错误 · 发现 ${warnings} 项告警提示`
        : `质检通过 · 已检 ${run.filesChecked?.length || 0} 份文档`

  const hero = h('div', { class: `v5-dg-report-hero is-${statusTone}` }, [
    h('div', { class: 'v5-dg-report-hero-copy' }, [
      h('div', { id: 'v5-dg-report-headline', class: 'v5-dg-report-headline', text: statusHeadline }, [], d),
      h('div', {
        class: 'v5-dg-report-meta',
        text: run
          ? `执行规则 ${run.rulesExecuted?.length || 0} 项 · 耗时 ${run.durationMs ?? 0} ms · 最近运行 ${String(run.ranAt || '').slice(0, 19).replace('T', ' ')}`
          : '点击右侧按钮，对项目文档执行 0-Token 确定性规则质检。',
      }, [], d),
    ], d),
    h('button', {
      id: 'v5-dg-btn-run-ci-main',
      type: 'button',
      class: 'v5-dg-btn v5-dg-btn-primary',
      disabled: runningCi,
      text: runningCi ? '质检运行中…' : '立即运行文档 CI',
      on: { click: () => onRunCi() },
    }, [], d),
  ], d)
  container.appendChild(hero)

  const findingsWrap = h('div', { class: 'v5-dg-section' }, [
    h('div', { class: 'v5-dg-section-label', text: `质检结果明细（${run?.findings?.length || 0}）` }, [], d),
  ], d)

  if (!run) {
    findingsWrap.appendChild(
      h('div', { class: 'v5-dg-empty-inline', text: '运行质检后，所有命中行都将支持一键点击跳转至对应文档预览。' }, [], d),
    )
  } else if (!run.findings || run.findings.length === 0) {
    findingsWrap.appendChild(
      h('div', { class: 'v5-dg-pass-box', text: '全部启用规则均已通过，未发现占位符、重复段落、数值矛盾或受众规范冲突。' }, [], d),
    )
  } else {
    const list = h('div', { class: 'v5-dg-finding-list' }, [], d)
    for (let i = 0; i < run.findings.length; i += 1) {
      const f = run.findings[i]
      const isErr = f.severity === 'error'
      list.appendChild(
        h('button', {
          type: 'button',
          class: `v5-dg-finding-row is-${isErr ? 'error' : 'warn'}`,
          dataset: {
            findingIndex: String(i),
            findingFile: f.file || '',
            ...(f.fileId ? { findingFileId: f.fileId } : {}),
            findingLine: String(f.line || 1),
          },
          on: { click: () => onJumpToFinding(f) },
        }, [
          h('div', { class: 'v5-dg-finding-top' }, [
            h('span', { class: `v5-dg-sev-pill is-${isErr ? 'error' : 'warn'}`, text: isErr ? '阻断' : '告警' }, [], d),
            h('span', { class: 'v5-dg-finding-rule', text: f.ruleId || f.rule }, [], d),
            h('span', { class: 'v5-dg-finding-loc', text: `${f.file}:${f.line}` }, [], d),
          ], d),
          h('div', { class: 'v5-dg-finding-msg', text: f.message }, [], d),
          f.suggestion ? h('div', { class: 'v5-dg-finding-sug', text: `建议：${f.suggestion}` }, [], d) : null,
          f.snippet ? h('div', { class: 'v5-dg-finding-snip', text: f.snippet }, [], d) : null,
        ], d),
      )
    }
    findingsWrap.appendChild(list)
  }
  container.appendChild(findingsWrap)

  const links = Array.isArray(vaultLinks?.links) ? vaultLinks.links : []
  const vaultSec = h('div', { class: 'v5-dg-section' }, [
    h('div', { class: 'v5-dg-section-label', text: `个人空间只读引用清单（${links.length}）` }, [], d),
  ], d)

  if (links.length === 0) {
    vaultSec.appendChild(
      h('div', {
        class: 'v5-dg-empty-inline',
        text: '当前项目尚未登记 vault-links.json 个人空间只读引用。登记后将在此展示权威级别与快照校验状态。',
      }, [], d),
    )
  } else {
    const vList = h('div', { class: 'v5-dg-vault-list' }, [], d)
    for (const link of links) {
      const auth = AUTHORITY_LABELS[link.authority] || AUTHORITY_LABELS.reference_only
      const snapLabel = !link.localSnapshotPath
        ? '元数据引用'
        : !link.snapshotExists
          ? '快照缺失'
          : link.snapshotShaMatches === false
            ? '校验和不匹配'
            : '快照已核验'
      const snapCls = !link.snapshotExists || link.snapshotShaMatches === false ? 'is-error' : 'is-pass'
      vList.appendChild(
        h('div', { class: 'v5-dg-vault-card', dataset: { vaultLinkId: link.id } }, [
          h('div', { class: 'v5-dg-vault-card-head' }, [
            h('span', { class: 'v5-dg-vault-title', text: link.title }, [], d),
            h('div', { class: 'v5-dg-vault-badges' }, [
              h('span', { class: `v5-dg-mini-pill ${auth.cls}`, text: auth.text }, [], d),
              h('span', { class: 'v5-dg-mini-pill is-neutral', text: link.readOnly !== false ? '只读锁定' : '非只读' }, [], d),
              h('span', { class: `v5-dg-mini-pill ${snapCls}`, text: snapLabel }, [], d),
            ], d),
          ], d),
          h('div', {
            class: 'v5-dg-vault-meta',
            text: `ref://vault/${link.id}${link.version ? ` · ${link.version}` : ''}${link.localSnapshotPath ? ` · ${link.localSnapshotPath}` : ''}`,
          }, [], d),
          link.excerpt ? h('div', { class: 'v5-dg-vault-excerpt', text: link.excerpt }, [], d) : null,
        ], d),
      )
    }
    vaultSec.appendChild(vList)
  }
  container.appendChild(vaultSec)
}
