// Desktop Right-Mid Floating Personalization Trigger & Layered Slide-Over Drawer (`v6-shell/personalization-drawer.js`).
// Pinned strictly to the vertical midpoint of the right viewport edge (unaffected by scroll/composer/topbar).
// Restores exact composer textarea focus & selection range on mouse dismiss/save or trigger focus on keyboard.

import { getPersonalization, saveGlobalPersonalization, saveProjectPersonalization } from '../../modules/api/personalization.js'
import { getChatProject, getChatProjectId, state } from '../../modules/state.js'
import { clearEl, h, resolveDoc } from '../v5-shell/dom-utils.js'
import { createV6Icon, v6Btn } from './icons.js'

const STYLES = [['balanced', '默认均衡'], ['brief', '先给结论'], ['steps', '分点阅读']]

function buildPreviewText(style) {
  const lines = ['周五 16 点前，请小周核对北门值班表。', '核对后把排班表发给前台。']
  if (style === 'brief') return lines[0]
  if (style === 'steps') return lines.map((l, i) => `${i + 1}. ${l}`).join('\n')
  return lines.join('')
}

function captureComposerCursor(d) {
  const el = d?.activeElement
  const isTextInput = Boolean(
    el && (el.tagName === 'TEXTAREA' || el.id === 'v5-c3-input' || el.id === 'chat-input' || el.id === 'v6-space-dock-input'),
  )
  if (!isTextInput) return null
  const start = Number.isFinite(el.selectionStart) ? el.selectionStart : String(el.value || '').length
  const end = Number.isFinite(el.selectionEnd) ? el.selectionEnd : start
  return { el, start, end, dir: el.selectionDirection || 'none' }
}

export function createPersonalizationDrawerController({
  hostEl = null, doc = null, ctx = {}, handleEscape = true,
  fetchPersonalizationFn = getPersonalization,
  saveGlobalFn = saveGlobalPersonalization,
  saveProjectFn = saveProjectPersonalization,
  onSaved = null,
} = {}) {
  const getDoc = () => resolveDoc(doc)
  let fabEl = null
  let scrimEl = null
  let drawerEl = null
  let open = false
  let saving = false
  let savedCursor = null
  let openedByKeyboard = false
  let cachedView = null
  let formDraft = null

  function resolveScopeContext() {
    const cid = getChatProjectId(state)
    const proj = getChatProject(state) || (state.projects || []).find((p) => p?.id === cid) || state.activeProject || null
    const isMain = !proj || proj.kind === 'main'
    return { isMain, projectId: isMain ? null : proj.id, title: isMain ? '主助理' : proj.title || '当前空间' }
  }

  function restoreFocusAfterClose() {
    if (openedByKeyboard || !savedCursor?.el) {
      fabEl?.focus?.({ preventScroll: true })
      return
    }
    savedCursor.el.focus?.({ preventScroll: true })
    savedCursor.el.setSelectionRange?.(savedCursor.start, savedCursor.end, savedCursor.dir)
  }

  function closeDrawer() {
    if (!open) return false
    open = false
    scrimEl?.classList?.add?.('hidden')
    drawerEl?.classList?.add?.('hidden')
    fabEl?.setAttribute?.('aria-expanded', 'false')
    restoreFocusAfterClose()
    savedCursor = null
    openedByKeyboard = false
    return true
  }

  function initDraftFromView(view, isMain) {
    const g = view?.global || { displayName: '', replyStyle: 'balanced', instruction: '', reviewFirst: false }
    const sp = view?.space || { scope: 'inherit', followStyle: true, followInstruction: false, displayName: '', replyStyle: g.replyStyle, instruction: '' }
    formDraft = isMain
      ? { isMain: true, displayName: g.displayName || '', replyStyle: g.replyStyle || 'balanced', instruction: g.instruction || '', reviewFirst: Boolean(g.reviewFirst) }
      : {
          isMain: false, scope: sp.scope === 'own' ? 'own' : 'inherit',
          followStyle: Boolean(sp.followStyle), followInstruction: Boolean(sp.followInstruction),
          displayName: sp.displayName || '', replyStyle: sp.replyStyle || g.replyStyle || 'balanced', instruction: sp.instruction || '',
        }
  }

  async function submitSave(scopeCtx, reset = false) {
    if (saving) return
    saving = true
    try {
      const res = scopeCtx.isMain
        ? await saveGlobalFn(reset ? { reset: true } : {
            displayName: formDraft.displayName.trim(), replyStyle: formDraft.replyStyle,
            instruction: formDraft.instruction, reviewFirst: Boolean(formDraft.reviewFirst),
          })
        : await saveProjectFn(scopeCtx.projectId, reset ? { reset: true } : {
            scope: formDraft.scope, followStyle: formDraft.followStyle, followInstruction: formDraft.followInstruction,
            displayName: formDraft.displayName.trim(), replyStyle: formDraft.replyStyle, instruction: formDraft.instruction,
          })
      cachedView = res || cachedView
      state.activePersonalization = cachedView
      onSaved?.(cachedView)
      ctx.showToast?.(reset ? '已恢复默认个性化设置' : '个性化设置已保存', 'ok', 2600)
      closeDrawer()
    } catch (err) {
      ctx.showToast?.(err?.message || '保存个性化设置失败', 'warn', 3600)
    } finally {
      saving = false
    }
  }

  function renderDrawer() {
    const d = getDoc()
    if (!d || !drawerEl) return
    clearEl(drawerEl)
    if (!open) return

    const scopeCtx = resolveScopeContext()
    const g = cachedView?.global || { displayName: '', replyStyle: 'balanced', instruction: '', reviewFirst: false }
    if (!formDraft || formDraft.isMain !== scopeCtx.isMain) initDraftFromView(cachedView, scopeCtx.isMain)
    const canInherit = !scopeCtx.isMain
    const isLinked = canInherit && formDraft.scope === 'inherit'
    const inheritsStyle = isLinked && formDraft.followStyle
    const inheritsInstr = isLinked && formDraft.followInstruction
    const effStyle = inheritsStyle ? (g.replyStyle || 'balanced') : formDraft.replyStyle
    const effInstr = inheritsInstr ? (g.instruction || '') : formDraft.instruction
    const followers = Array.isArray(cachedView?.followers) ? cachedView.followers : []

    const head = h('header', { class: 'v6-pers-head' }, [
      h('div', { class: 'v6-pers-head-copy' }, [
        h('span', { class: 'v6-pers-kicker', text: '个性化' }, [], d),
        h('h2', { id: 'v6-pers-title', class: 'v6-pers-title', text: scopeCtx.title }, [], d),
      ], d),
      v6Btn({ id: 'v6-pers-close', class: 'v6-icon-btn', 'aria-label': '关闭个性化', on: { click: closeDrawer } }, [createV6Icon('close', 18, '', d)], d),
    ], d)

    const previewNameEl = h('b', { text: formDraft.displayName.trim() || scopeCtx.title }, [], d)
    const previewBodyEl = h('p', { class: 'v6-pers-preview-body', text: buildPreviewText(effStyle) }, [], d)
    const syncPreview = () => {
      previewNameEl.textContent = formDraft.displayName.trim() || scopeCtx.title
      previewBodyEl.textContent = buildPreviewText(inheritsStyle ? (g.replyStyle || 'balanced') : formDraft.replyStyle)
    }

    const followToggle = (fieldKey, label) => !isLinked ? null : h('label', { class: 'v6-pers-follow' }, [
      h('input', {
        type: 'checkbox', checked: Boolean(formDraft[fieldKey]),
        on: {
          change: (e) => {
            formDraft[fieldKey] = Boolean(e.target?.checked)
            if (!formDraft.followStyle && !formDraft.followInstruction) formDraft.scope = 'own'
            renderDrawer()
          },
        },
      }, [], d),
      h('span', { text: `${label}沿用主助理` }, [], d),
    ], d)

    const bodyKids = [
      !canInherit
        ? h('p', { class: 'v6-pers-scope-note', text: '空间默认沿用主助理的回复方式；补充说明与「偏好与规范.md」同步，各空间可按需勾选沿用或独立覆写。' }, [], d)
        : h('fieldset', { class: 'v6-pers-field' }, [
            h('legend', { class: 'v6-pers-label', text: '这个空间怎么设置？' }, [], d),
            h('div', { class: 'v6-pers-radio-row' }, [['inherit', '沿用主助理'], ['own', '独立设置']].map(([val, lbl]) =>
              h('label', { class: `v6-pers-chip${formDraft.scope === val ? ' is-selected' : ''}` }, [
                h('input', {
                  type: 'radio', name: 'v6-pers-scope', value: val, checked: formDraft.scope === val,
                  on: {
                    change: () => {
                      formDraft.scope = val
                      if (val === 'inherit' && !formDraft.followStyle && !formDraft.followInstruction) formDraft.followStyle = true
                      renderDrawer()
                    },
                  },
                }, [], d),
                h('span', { text: lbl }, [], d),
              ], d),
            ), d),
            h('p', { class: 'v6-pers-hint', text: isLinked ? '勾选的项目随主助理同步，其余只用于这个空间。' : '仅在这个空间生效，不随主助理更新。' }, [], d),
          ], d),
      h('label', { class: 'v6-pers-field' }, [
        h('span', { class: 'v6-pers-label', text: '显示名' }, [], d),
        h('input', {
          id: 'v6-pers-display-name', type: 'text', class: 'v6-pers-input', autocomplete: 'off',
          placeholder: scopeCtx.title, value: formDraft.displayName,
          on: { input: (e) => { formDraft.displayName = String(e.target?.value || ''); syncPreview() } },
        }, [], d),
      ], d),
      h('fieldset', { class: 'v6-pers-field' }, [
        h('div', { class: 'v6-pers-row-head' }, [h('span', { class: 'v6-pers-label', text: '回复方式' }, [], d), followToggle('followStyle', '回复方式')], d),
        h('div', { class: 'v6-pers-radio-row', role: 'radiogroup', 'aria-label': '回复方式' }, STYLES.map(([val, lbl]) =>
          h('label', { class: `v6-pers-chip${effStyle === val ? ' is-selected' : ''}${inheritsStyle ? ' is-disabled' : ''}` }, [
            h('input', {
              type: 'radio', name: 'v6-pers-style', value: val, checked: effStyle === val, disabled: inheritsStyle,
              on: { change: () => { formDraft.replyStyle = val; renderDrawer() } },
            }, [], d),
            h('span', { text: lbl }, [], d),
          ], d),
        ), d),
      ], d),
      h('div', { class: 'v6-pers-field' }, [
        h('div', { class: 'v6-pers-row-head' }, [h('label', { for: 'v6-pers-instruction', class: 'v6-pers-label', text: '补充说明' }, [], d), followToggle('followInstruction', '补充说明')], d),
        h('textarea', {
          id: 'v6-pers-instruction', class: 'v6-pers-textarea', rows: '4',
          placeholder: inheritsInstr ? '已沿用主助理的「偏好与规范.md」' : '例如：遇到不同日期先列各自来源；金额保留两位小数。',
          value: effInstr, disabled: inheritsInstr,
          on: { input: (e) => { formDraft.instruction = String(e.target?.value || '') } },
        }, [], d),
        h('p', { class: 'v6-pers-hint', text: scopeCtx.isMain ? '保存后同步写入「偏好与规范.md」并由线上助理自动遵循。' : '仅覆盖本空间指令，保存后立即可见于本空间助理上下文。' }, [], d),
      ], d),
      h('section', { class: 'v6-pers-preview' }, [
        h('div', { class: 'v6-pers-preview-head' }, [previewNameEl, h('small', { text: '显示预览' }, [], d)], d),
        previewBodyEl,
      ], d),
    ]

    if (scopeCtx.isMain) {
      bodyKids.push(
        h('label', { class: 'v6-pers-check-row' }, [
          h('input', { type: 'checkbox', checked: Boolean(formDraft.reviewFirst), on: { change: (e) => { formDraft.reviewFirst = Boolean(e.target?.checked) } } }, [], d),
          h('span', { text: '待我审核的先看' }, [], d),
        ], d),
        h('section', { class: 'v6-pers-followers' }, [
          h('h3', { class: 'v6-pers-label', text: '沿用这些偏好的空间' }, [], d),
          ...(followers.length
            ? followers.map((f) => h('div', { class: 'v6-pers-follower-row' }, [h('span', { text: f.title }, [], d), h('small', { text: (f.fields || []).join('、') }, [], d)], d))
            : [h('p', { class: 'v6-pers-hint', text: '目前还没有其他空间沿用。' }, [], d)]),
        ], d),
      )
    }

    const foot = h('footer', { class: 'v6-pers-foot' }, [
      v6Btn({ id: 'v6-pers-reset', class: 'v6-pers-btn-ghost', text: '恢复默认', on: { click: () => void submitSave(scopeCtx, true) } }, [], d),
      h('div', { class: 'v6-pers-foot-actions' }, [
        v6Btn({ id: 'v6-pers-cancel', class: 'v6-pers-btn-ghost', text: '取消', on: { click: closeDrawer } }, [], d),
        v6Btn({ id: 'v6-pers-save', class: 'v6-pers-btn-primary', text: saving ? '保存中…' : '保存', on: { click: () => void submitSave(scopeCtx, false) } }, [], d),
      ], d),
    ], d)

    drawerEl.append(head, h('div', { class: 'v6-pers-body' }, bodyKids, d), foot)
  }

  async function openDrawer(triggerEvent = null) {
    const d = getDoc()
    if (!d || !ensureDom()) return false
    openedByKeyboard = Boolean(triggerEvent && triggerEvent.detail === 0)
    savedCursor = openedByKeyboard ? null : captureComposerCursor(d)
    open = true
    formDraft = null
    scrimEl.classList.remove('hidden')
    drawerEl.classList.remove('hidden')
    fabEl?.setAttribute?.('aria-expanded', 'true')
    renderDrawer()

    const scopeCtx = resolveScopeContext()
    try {
      const view = await fetchPersonalizationFn(scopeCtx.projectId)
      cachedView = view
      state.activePersonalization = view
      initDraftFromView(view, scopeCtx.isMain)
      if (open) renderDrawer()
    } catch {
      // Keep editable fallback defaults if offline
    }
    return true
  }

  function ensureDom() {
    const d = getDoc()
    if (!d || !hostEl) return false
    if (fabEl?.parentNode === hostEl && drawerEl?.parentNode === hostEl) return true
    fabEl = v6Btn({
      id: 'v6-personalization-fab', class: 'v6-personalization-fab', title: '助理个性化设置',
      'aria-label': '打开助理个性化设置', 'aria-expanded': 'false', 'aria-controls': 'v6-personalization-drawer',
      on: { mousedown: (e) => { e?.preventDefault?.() }, click: (e) => { void (open ? closeDrawer() : openDrawer(e)) } },
    }, [createV6Icon('sliders', 18, '', d)], d)
    scrimEl = h('div', { id: 'v6-personalization-scrim', class: 'v6-pers-scrim hidden', on: { click: closeDrawer } }, [], d)
    drawerEl = h('aside', {
      id: 'v6-personalization-drawer', class: 'v6-pers-drawer hidden', role: 'dialog', 'aria-labelledby': 'v6-pers-title',
    }, [], d)
    hostEl.append(fabEl, scrimEl, drawerEl)
    return true
  }

  const onKeyDown = (e) => { if (handleEscape && e?.key === 'Escape' && !e.defaultPrevented && open) { e.preventDefault?.(); closeDrawer() } }

  function mount() { ensureDom(); if (handleEscape) getDoc()?.addEventListener?.('keydown', onKeyDown) }

  function destroy() {
    if (handleEscape) getDoc()?.removeEventListener?.('keydown', onKeyDown)
    fabEl?.remove?.(); scrimEl?.remove?.(); drawerEl?.remove?.()
    fabEl = scrimEl = drawerEl = null
    open = false
  }

  return { mount, destroy, openDrawer, closeDrawer, isOpen: () => open }
}
