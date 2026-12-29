// Tab 1 Pure-DOM Renderer: 目标受众洞悉卡 (Audience Persona + Personal Space Template Import/Save).

import { clearEl, h } from '../v5-shell/dom-utils.js'
import { createLabeledField, createTextArea, createTextInput } from './doc-governance-form-fields.js'
import { parseCsvOrLines, parseLinesOnly } from './doc-governance-presets.js'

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
