// Tab 2 Pure-DOM Renderer: 项目质检规则 (Visual 8-Rule Composer + 3 Starter Packs).
// Preserves all internal rule keys, option schemas, DOM IDs, and dataset attributes.

import { clearEl, h } from '../v5-shell/dom-utils.js'
import { createCheckItem, createLabeledField, createTextArea, createTextInput } from './doc-governance-form-fields.js'
import {
  DOC_CI_RULE_CATALOG,
  DOC_CI_STARTER_PACKS,
  formatKeyValueMap,
  formatTermMappings,
  parseCsvOrLines,
  parseKeyValueMap,
  parseTermMappings,
} from './doc-governance-presets.js'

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
          placeholder: '额外自定义占位标记（默认已内置 [待补充]、TODO、TBD 等未完成标记）',
          onInput: (val) => onUpdateOptions({ tokens: parseCsvOrLines(val) }),
        }),
      ], d)

    case 'vault_ref_integrity':
      return h('div', { class: 'v5-dg-rule-opts-row' }, [
        createCheckItem(d, {
          id: `v5-dg-opt-${rule.type}-draft`,
          label: '禁止引用内部草稿作为正式依据',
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
        h('option', { value: 'forbid', text: '禁止出现' }, [], d),
        h('option', { value: 'require', text: '必须包含' }, [], d),
      ], d)
      modeSel.value = opts.mode === 'require' ? 'require' : 'forbid'
      return h('div', { class: 'v5-dg-rule-opts-col' }, [
        h('div', { class: 'v5-dg-form-grid' }, [
          createTextInput(d, {
            id: `v5-dg-opt-${rule.type}-pattern`,
            value: typeof opts.pattern === 'string' ? opts.pattern : '',
            placeholder: '匹配关键词或表达式，如：内部草稿|机密未审',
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
      placeholder: '留空默认自动扫描交付区全部文档',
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
      h('option', { value: 'error', text: '阻断发布' }, [], d),
      h('option', { value: 'warn', text: '仅提示' }, [], d),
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
