// Full-Screen Mobile Personalization Page (`v6-mobile/mobile-personalization.js`).
// Triggered exclusively from the mobile chat heading (zero desktop floating button on mobile).
// Shares the exact layered personalization API & returns cleanly without forcing mobile keyboard open.

import {
  getPersonalization,
  saveGlobalPersonalization,
  saveProjectPersonalization,
} from '../../modules/api/personalization.js'
import { h, svgIcon } from './mobile-sheets.js'

const STYLES = [
  ['balanced', '默认均衡'],
  ['brief', '先给结论'],
  ['steps', '分点阅读'],
]

export function createMobilePersonalizationPage({
  doc,
  hostEl,
  fetchPersonalizationFn = getPersonalization,
  saveGlobalFn = saveGlobalPersonalization,
  saveProjectFn = saveProjectPersonalization,
  onClose,
  onSaved,
  onNotice,
}) {
  let visible = false
  let saving = false
  let scopeCtx = { isMain: true, projectId: null, title: '主助理' }
  let cachedView = null
  let draft = null

  const rootEl = h(doc, 'section', {
    id: 'v6m-personalization-page',
    className: 'v6m-page v6m-pers-page',
    'aria-label': '会话个性化设置',
    hidden: true,
  })
  hostEl.appendChild(rootEl)

  function initDraft(view, isMain) {
    const g = view?.global || { displayName: '', replyStyle: 'balanced', instruction: '', reviewFirst: false }
    const sp = view?.space || { scope: 'inherit', followStyle: true, followInstruction: false, displayName: '', replyStyle: g.replyStyle, instruction: '' }
    draft = isMain
      ? { displayName: g.displayName || '', replyStyle: g.replyStyle || 'balanced', instruction: g.instruction || '', reviewFirst: Boolean(g.reviewFirst) }
      : {
          scope: sp.scope === 'own' ? 'own' : 'inherit',
          followStyle: Boolean(sp.followStyle),
          followInstruction: Boolean(sp.followInstruction),
          displayName: sp.displayName || '',
          replyStyle: sp.replyStyle || g.replyStyle || 'balanced',
          instruction: sp.instruction || '',
        }
  }

  async function submitSave(reset = false) {
    if (saving || !draft) return
    saving = true
    render()
    try {
      const res = scopeCtx.isMain
        ? await saveGlobalFn(reset ? { reset: true } : {
            displayName: draft.displayName.trim(),
            replyStyle: draft.replyStyle,
            instruction: draft.instruction,
            reviewFirst: Boolean(draft.reviewFirst),
          })
        : await saveProjectFn(scopeCtx.projectId, reset ? { reset: true } : {
            scope: draft.scope,
            followStyle: draft.followStyle,
            followInstruction: draft.followInstruction,
            displayName: draft.displayName.trim(),
            replyStyle: draft.replyStyle,
            instruction: draft.instruction,
          })
      cachedView = res || cachedView
      onSaved?.(cachedView)
      onNotice?.(reset ? '已恢复默认设置' : '已保存个性化设置')
      close()
    } catch (err) {
      onNotice?.(err?.message || '保存失败，请重试')
    } finally {
      saving = false
      if (visible) render()
    }
  }

  function render() {
    if (!visible) return
    const g = cachedView?.global || { displayName: '', replyStyle: 'balanced', instruction: '', reviewFirst: false }
    if (!draft) initDraft(cachedView, scopeCtx.isMain)
    const isLinked = !scopeCtx.isMain && draft.scope === 'inherit'
    const inheritsStyle = isLinked && draft.followStyle
    const inheritsInstr = isLinked && draft.followInstruction
    const effStyle = inheritsStyle ? (g.replyStyle || 'balanced') : draft.replyStyle
    const effInstr = inheritsInstr ? (g.instruction || '') : draft.instruction

    const header = h(doc, 'header', { className: 'v6m-header v6m-pers-header' }, [
      h(doc, 'button', {
        type: 'button', className: 'v6m-pers-back', dataset: { action: 'close-personalization' }, 'aria-label': '返回对话',
        on: { click: close },
      }, [svgIcon(doc, 'back', 20), h(doc, 'span', { text: '返回' })]),
      h(doc, 'strong', { className: 'v6m-pers-heading', text: `${scopeCtx.title} · 个性化` }),
      h(doc, 'button', {
        type: 'button', className: 'v6m-pers-save', dataset: { action: 'save-personalization' }, disabled: saving,
        text: saving ? '保存中' : '保存', on: { click: () => void submitSave(false) },
      }),
    ])

    const rows = []
    if (!scopeCtx.isMain) {
      rows.push(h(doc, 'div', { className: 'v6m-pers-card' }, [
        h(doc, 'div', { className: 'v6m-pers-label', text: '这个空间怎么设置？' }),
        h(doc, 'div', { className: 'v6m-pers-seg' }, [['inherit', '沿用主助理'], ['own', '独立设置']].map(([val, lbl]) =>
          h(doc, 'button', {
            type: 'button', className: `v6m-pers-pill${draft.scope === val ? ' is-active' : ''}`, text: lbl,
            on: {
              click: () => {
                draft.scope = val
                if (val === 'inherit' && !draft.followStyle && !draft.followInstruction) draft.followStyle = true
                render()
              },
            },
          }),
        )),
      ]))
    }

    rows.push(h(doc, 'div', { className: 'v6m-pers-card' }, [
      h(doc, 'label', { className: 'v6m-pers-label', text: '显示名' }),
      h(doc, 'input', {
        type: 'text', className: 'v6m-pers-input', value: draft.displayName, placeholder: scopeCtx.title,
        on: { input: (e) => { draft.displayName = String(e.target?.value || '') } },
      }),
    ]))

    const makeFollow = (key, label) => !isLinked ? null : h(doc, 'label', { className: 'v6m-pers-follow' }, [
      h(doc, 'input', {
        type: 'checkbox', ...(draft[key] ? { checked: true } : {}),
        on: {
          change: (e) => {
            draft[key] = Boolean(e.target?.checked)
            if (!draft.followStyle && !draft.followInstruction) draft.scope = 'own'
            render()
          },
        },
      }),
      h(doc, 'span', { text: `${label}沿用主助理` }),
    ])

    rows.push(h(doc, 'div', { className: 'v6m-pers-card' }, [
      h(doc, 'div', { className: 'v6m-pers-row-head' }, [h(doc, 'span', { className: 'v6m-pers-label', text: '回复方式' }), makeFollow('followStyle', '回复方式')]),
      h(doc, 'div', { className: 'v6m-pers-seg' }, STYLES.map(([val, lbl]) =>
        h(doc, 'button', {
          type: 'button', className: `v6m-pers-pill${effStyle === val ? ' is-active' : ''}`, disabled: inheritsStyle, text: lbl,
          on: { click: () => { draft.replyStyle = val; render() } },
        }),
      )),
    ]))

    rows.push(h(doc, 'div', { className: 'v6m-pers-card' }, [
      h(doc, 'div', { className: 'v6m-pers-row-head' }, [h(doc, 'span', { className: 'v6m-pers-label', text: '补充说明' }), makeFollow('followInstruction', '补充说明')]),
      h(doc, 'textarea', {
        className: 'v6m-pers-textarea', rows: '4', value: effInstr, disabled: inheritsInstr,
        placeholder: inheritsInstr ? '已沿用主助理的「偏好与规范.md」' : '例如：遇到不同日期先列出各自来源…',
        on: { input: (e) => { draft.instruction = String(e.target?.value || '') } },
      }),
    ]))

    rows.push(h(doc, 'button', {
      type: 'button', className: 'v6m-pers-reset', text: '恢复默认设置',
      on: { click: () => void submitSave(true) },
    }))

    rootEl.replaceChildren(header, h(doc, 'div', { className: 'v6m-pers-scroll' }, rows))
  }

  async function open({ isMain = true, projectId = null, title = '主助理' } = {}) {
    scopeCtx = { isMain: Boolean(isMain), projectId: isMain ? null : projectId, title: title || '主助理' }
    draft = null
    visible = true
    rootEl.hidden = false
    render()
    try {
      const view = await fetchPersonalizationFn(scopeCtx.projectId)
      cachedView = view
      initDraft(view, scopeCtx.isMain)
      if (visible) render()
    } catch {
      // keep editable defaults
    }
  }

  function close() {
    if (!visible) return
    visible = false
    rootEl.hidden = true
    onClose?.()
  }

  return {
    el: rootEl,
    open,
    close,
    isOpen: () => visible,
    destroy: () => { visible = false; rootEl.remove() },
  }
}
