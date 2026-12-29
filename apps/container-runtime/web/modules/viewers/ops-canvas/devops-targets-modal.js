// Persistent solid-porcelain modal for creating/editing encrypted DevOps target bindings.
// Mounts on document.body so incoming SSE canvas updates never clobber in-progress secret inputs.

import {
  DEVOPS_TARGET_KINDS,
  KIND_META,
  saveProjectDevopsTarget,
  validateAndBuildDevopsTargetPayload,
} from './devops-targets-api.js'
import { appendDevopsTargetKindFields, makeModalField } from './devops-targets-modal-fields.js'
import { makeEl } from './probes-and-vendors.js'

export function createDevopsTargetsModalController({ getProjectId, onSaved, fetchFn, getFetchFn } = {}) {
  let scrimEl = null
  let isOpen = false
  let activeKind = 'git_repo'
  let editingTarget = null
  let saving = false

  const onKeyDown = (e) => {
    if (isOpen && e?.key === 'Escape' && !saving) {
      e.preventDefault?.()
      close()
    }
  }

  function unmountDom() {
    if (scrimEl) {
      scrimEl.remove?.()
      if (scrimEl.parentNode) scrimEl.parentNode.removeChild(scrimEl)
      scrimEl = null
    }
    if (typeof window !== 'undefined') window.removeEventListener?.('keydown', onKeyDown)
  }

  function close() {
    isOpen = false
    saving = false
    editingTarget = null
    unmountDom()
  }

  function renderModal() {
    if (!isOpen || typeof document === 'undefined' || !document.body) return
    if (!scrimEl) {
      scrimEl = makeEl('div', 'mp-devops-modal-scrim')
      scrimEl.id = 'mp-devops-modal-scrim'
      scrimEl.addEventListener('click', (e) => {
        if (e?.target === scrimEl && !saving) close()
      })
      document.body.appendChild(scrimEl)
      if (typeof window !== 'undefined') window.addEventListener?.('keydown', onKeyDown)
    }

    const dialog = makeEl('section', 'mp-devops-modal')
    dialog.id = 'mp-devops-modal'
    dialog.setAttribute('role', 'dialog')
    dialog.setAttribute('aria-modal', 'true')
    dialog.setAttribute('aria-label', editingTarget ? '编辑接入配置' : '新增接入配置')
    dialog.addEventListener('click', (e) => e?.stopPropagation?.())

    const header = makeEl('div', 'mp-devops-modal-head')
    header.appendChild(makeEl('h3', 'mp-devops-modal-title', editingTarget ? `编辑${KIND_META[activeKind].label}` : '新增接入配置'))
    const closeBtn = makeEl('button', 'mp-devops-modal-close', '×')
    closeBtn.type = 'button'
    closeBtn.id = 'btn-mp-devops-modal-close'
    closeBtn.setAttribute('aria-label', '关闭接入配置弹窗')
    closeBtn.addEventListener('click', () => { if (!saving) close() })
    header.appendChild(closeBtn)
    dialog.appendChild(header)

    if (!editingTarget) {
      const tabs = makeEl('div', 'mp-devops-kind-tabs')
      tabs.setAttribute('role', 'tablist')
      for (const k of DEVOPS_TARGET_KINDS) {
        const tab = makeEl('button', `mp-devops-kind-tab${activeKind === k ? ' is-active' : ''}`, KIND_META[k].label)
        tab.type = 'button'
        tab.dataset.kindTab = k
        tab.setAttribute('role', 'tab')
        tab.setAttribute('aria-selected', String(activeKind === k))
        tab.addEventListener('click', () => {
          if (activeKind !== k && !saving) {
            activeKind = k
            renderModal()
          }
        })
        tabs.appendChild(tab)
      }
      dialog.appendChild(tabs)
    }

    const form = makeEl('form', 'mp-devops-form')
    form.id = 'mp-devops-target-form'
    const cfg = editingTarget?.config || {}
    const fields = {}

    const labelF = makeModalField({
      id: 'devops-label',
      label: '接入名称',
      value: editingTarget?.label || '',
      placeholder: activeKind === 'git_repo' ? '例如：业务主仓库' : activeKind === 'agentdeploy_app' ? '例如：小工坊网页预览' : '例如：构建编译主机',
      required: true,
    })
    fields.label = labelF.input
    form.appendChild(labelF.wrap)
    appendDevopsTargetKindFields(form, activeKind, cfg, editingTarget, fields)

    if (editingTarget?.hasSecret) {
      const clearRow = makeEl('label', 'mp-devops-checkbox-row')
      const cb = makeEl('input', '')
      cb.type = 'checkbox'
      cb.id = 'devops-clear-secret'
      fields.clearSecret = cb
      clearRow.append(
        cb,
        makeEl('span', '', `清除已存密钥${editingTarget.secretHint ? `（当前：${editingTarget.secretHint}）` : ''}`),
      )
      form.appendChild(clearRow)
    }

    const errSlot = makeEl('div', 'mp-devops-error-slot')
    const setError = (msg) => {
      errSlot.replaceChildren()
      if (!msg) return
      const errBanner = makeEl('div', 'mp-devops-error-banner', msg)
      errBanner.id = 'mp-devops-modal-error'
      errBanner.setAttribute('role', 'alert')
      errSlot.appendChild(errBanner)
    }

    const foot = makeEl('div', 'mp-devops-modal-foot')
    const cancelBtn = makeEl('button', 'ops-btn-subtle', '取消')
    cancelBtn.type = 'button'
    cancelBtn.addEventListener('click', () => { if (!saving) close() })

    const submitBtn = makeEl('button', 'btn btn-primary mp-devops-submit-btn', '加密保存配置')
    submitBtn.type = 'submit'
    submitBtn.id = 'btn-mp-devops-submit'

    const setSaving = (next) => {
      saving = next
      closeBtn.disabled = next
      cancelBtn.disabled = next
      submitBtn.disabled = next
      submitBtn.textContent = next ? '保存中…' : '加密保存配置'
    }

    foot.append(cancelBtn, submitBtn)
    form.append(errSlot, foot)

    form.addEventListener('submit', async (e) => {
      e?.preventDefault?.()
      if (saving) return
      const projectId = getProjectId?.()
      if (!projectId) {
        setError('当前未选中工程，无法保存接入配置')
        return
      }
      const validated = validateAndBuildDevopsTargetPayload(activeKind, fields, editingTarget)
      if (validated.error) {
        setError(validated.error)
        return
      }
      setError('')
      setSaving(true)
      try {
        const activeFetch = getFetchFn?.() || fetchFn
        const res = await saveProjectDevopsTarget(projectId, validated.payload, {
          targetId: validated.targetId,
          ...(activeFetch ? { fetchFn: activeFetch } : {}),
        })
        setSaving(false)
        close()
        onSaved?.(res?.target || null)
      } catch (err) {
        setSaving(false)
        setError(err?.message || '保存接入配置失败，请检查字段后重试')
      }
    })

    dialog.appendChild(form)
    scrimEl.replaceChildren(dialog)
  }

  return {
    open({ kind = 'git_repo', target = null } = {}) {
      editingTarget = target || null
      activeKind = target?.kind || (DEVOPS_TARGET_KINDS.includes(kind) ? kind : 'git_repo')
      saving = false
      isOpen = true
      renderModal()
    },
    close,
    isOpen: () => isOpen,
    destroy: close,
  }
}
