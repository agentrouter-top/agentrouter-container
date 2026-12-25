// Operator Inbox, Concierge Manual-Release Banner, Operator Control Bar, Release Modal & Operator Auth Modal.

import * as api from '../modules/api.js'
import { renderAccountSection } from '../modules/account-drawer.js'
import {
  formatBytes,
  hasPostStarterDeliverables,
  isManualReleaseProject,
  isProjectClosed,
  state,
} from '../modules/state.js'
import { el } from './shell-ui.js'

export function createOperatorInbox(ctx) {
  async function refreshOperatorInbox() {
    if (!state.me?.isExplicitOperator) {
      state.operatorProjects = []
      return []
    }
    try {
      const res = await api.listOperatorProjects(150)
      state.operatorProjects = Array.isArray(res?.projects) ? res.projects : []
    } catch {
      state.operatorProjects = []
    }
    ctx.syncDropIntakeFooterLinks()
    ctx.refreshAccountAndProjectDrawers()
    return state.operatorProjects
  }

  function renderConciergeManualBanner() {
    const bannerEl = el('concierge-manual-banner')
    if (!bannerEl) return
    const proj = state.activeProject
    if (
      state.viewMode !== 'workroom' ||
      !proj ||
      !isManualReleaseProject(proj) ||
      isProjectClosed(proj)
    ) {
      bannerEl.classList.add('hidden')
      bannerEl.replaceChildren()
      return
    }

    const hasOfficialDeliverable =
      proj.status === 'delivered' || hasPostStarterDeliverables(state.activeFiles, proj)
    let hasFollowUpAfterDeliverable = false
    if (hasOfficialDeliverable) {
      let lastDeliverableSeq = 0
      let lastCustomerSeq = 0
      for (const evt of state.events || []) {
        if (evt?.payload?.kind === 'card' && evt.payload.card?.type === 'deliverable_bundle') {
          lastDeliverableSeq = Math.max(lastDeliverableSeq, Number(evt.seq || 0))
        }
        if (evt?.actor?.role === 'customer' && evt.payload?.kind === 'text') {
          lastCustomerSeq = Math.max(lastCustomerSeq, Number(evt.seq || 0))
        }
      }
      hasFollowUpAfterDeliverable = lastCustomerSeq > lastDeliverableSeq
    }

    const showPendingCopy = !hasOfficialDeliverable || hasFollowUpAfterDeliverable
    const inputCount = (state.activeFiles || []).filter(
      (f) => f && f.area === 'inputs' && !String(f.mimeType || '').startsWith('audio/'),
    ).length

    bannerEl.replaceChildren()
    const inner = document.createElement('div')
    inner.className = 'concierge-manual-inner'

    const dot = document.createElement('span')
    dot.className = 'concierge-manual-dot'
    dot.setAttribute('aria-hidden', 'true')

    const copy = document.createElement('div')
    copy.className = 'concierge-manual-copy'
    if (showPendingCopy) {
      const strong = document.createElement('strong')
      strong.textContent =
        inputCount > 0 && !hasOfficialDeliverable
          ? `已收到全部 ${inputCount} 份资料 · 已受理 · 专属交付团队正在定制打磨`
          : '已受理 · 专属交付团队正在定制打磨'
      copy.append(
        strong,
        document.createTextNode(' — 您可随时补充材料或留言，成稿审核完成后将第一时间推送至右侧画布'),
      )
    } else {
      const strong = document.createElement('strong')
      strong.textContent = '正式成稿已推送至右侧画布'
      copy.append(
        strong,
        document.createTextNode(' — 请查收并确认验收；如需微调可随时继续补充材料或留言'),
      )
    }
    inner.append(dot, copy)
    bannerEl.appendChild(inner)
    bannerEl.classList.remove('hidden')
  }

  function renderOperatorControlBar() {
    const barEl = el('operator-control-bar')
    if (!barEl) return
    const proj = state.activeProject
    if (
      !state.me?.isExplicitOperator ||
      state.viewMode !== 'workroom' ||
      !proj ||
      proj.purgedAt
    ) {
      barEl.classList.add('hidden')
      barEl.replaceChildren()
      return
    }

    const isManual = isManualReleaseProject(proj)
    const inboxEntry = (state.operatorProjects || []).find((p) => p.id === proj.id)
    const customerName = inboxEntry?.customerDisplayName || proj.subject
    const workingCount = (state.activeFiles || []).filter(
      (f) =>
        f &&
        f.area === 'working' &&
        !String(f.filename || '').startsWith('.ar-') &&
        !String(f.path || '').startsWith('specialists/'),
    ).length

    barEl.replaceChildren()
    const inner = document.createElement('div')
    inner.className = 'operator-control-inner'

    const left = document.createElement('div')
    left.className = 'operator-control-left'

    const eyebrow = document.createElement('span')
    eyebrow.className = 'operator-bar-eyebrow'
    eyebrow.textContent = '运营把关台'

    const modePill = document.createElement('span')
    modePill.id = 'operator-release-mode-badge'
    modePill.className = `operator-mode-pill ${isManual ? 'is-manual' : 'is-auto'}`
    modePill.textContent = isManual ? '人工把关' : '自动交付'

    left.append(eyebrow, modePill)

    if (proj.subject && proj.subject !== state.me.subject) {
      const cust = document.createElement('span')
      cust.className = 'operator-bar-customer'
      cust.textContent = `客户：${customerName}`
      cust.title = `${customerName} (${proj.subject})`
      left.appendChild(cust)
    }

    const actions = document.createElement('div')
    actions.className = 'operator-control-actions'

    const toggleBtn = document.createElement('button')
    toggleBtn.type = 'button'
    toggleBtn.id = 'btn-operator-toggle-mode'
    toggleBtn.className = 'operator-bar-btn'
    toggleBtn.textContent = isManual ? '切换为自动交付' : '切换为人工把关'
    toggleBtn.addEventListener('click', () => {
      void handleOperatorToggleReleaseMode(toggleBtn)
    })

    const uploadWorkingBtn = document.createElement('button')
    uploadWorkingBtn.type = 'button'
    uploadWorkingBtn.id = 'btn-operator-upload-working'
    uploadWorkingBtn.className = 'operator-bar-btn'
    uploadWorkingBtn.textContent = '+ 上传内部草稿'
    uploadWorkingBtn.addEventListener('click', () => {
      el('operator-working-file-input')?.click()
    })

    const publishBtn = document.createElement('button')
    publishBtn.type = 'button'
    publishBtn.id = 'btn-operator-publish-release'
    publishBtn.className = 'operator-bar-btn is-primary'
    publishBtn.textContent = workingCount > 0 ? `正式发布交付 (${workingCount})` : '正式发布交付'
    publishBtn.addEventListener('click', () => {
      openOperatorReleaseModal()
    })

    actions.append(toggleBtn, uploadWorkingBtn, publishBtn)
    inner.append(left, actions)
    barEl.appendChild(inner)
    barEl.classList.remove('hidden')
  }

  async function handleOperatorToggleReleaseMode(triggerBtn = null) {
    if (!state.activeProjectId || !state.activeProject || !state.me?.isExplicitOperator) return
    const nextMode = isManualReleaseProject(state.activeProject) ? 'auto' : 'manual_release'
    if (triggerBtn) triggerBtn.disabled = true
    try {
      const res = await api.updateProjectReleaseMode(state.activeProjectId, nextMode)
      if (res?.project) {
        state.activeProject = res.project
      }
      ctx.renderWorkroomChrome()
      void refreshOperatorInbox()
      ctx.showToast(
        nextMode === 'manual_release'
          ? '已切换为「人工把关」模式（暂停 AI 自动回复，客户不可见内部草稿）'
          : '已切换为「自动交付」模式',
        'ok',
        3600,
      )
    } catch (err) {
      ctx.showToast(err?.message || '切换交付模式失败', 'warn')
    } finally {
      if (triggerBtn && triggerBtn.isConnected) triggerBtn.disabled = false
    }
  }

  function getOperatorWorkingFiles() {
    return (state.activeFiles || []).filter(
      (f) =>
        f &&
        f.area === 'working' &&
        !String(f.filename || '').startsWith('.ar-') &&
        !String(f.path || '').startsWith('specialists/') &&
        !String(f.path || '').startsWith('working/specialists/'),
    )
  }

  function renderOperatorReleaseFileOptions() {
    const listEl = el('operator-release-file-list')
    if (!listEl) return
    listEl.replaceChildren()
    const workingFiles = getOperatorWorkingFiles()
    const confirmBtn = el('btn-operator-release-confirm')

    if (workingFiles.length === 0) {
      const empty = document.createElement('div')
      empty.className = 'operator-release-empty'
      empty.textContent = '当前项目内部草稿区暂无文件，请先点击上方「+ 上传内部草稿」或在右侧画布保存草稿。'
      listEl.appendChild(empty)
      if (confirmBtn) confirmBtn.disabled = true
      return
    }

    if (confirmBtn) confirmBtn.disabled = false
    const ordered = [...workingFiles].reverse()
    ordered.forEach((f, idx) => {
      const row = document.createElement('label')
      row.className = 'operator-release-file-option'

      const cb = document.createElement('input')
      cb.type = 'checkbox'
      cb.name = 'workingFileId'
      cb.value = f.id
      cb.checked = idx === 0

      const meta = document.createElement('span')
      meta.className = 'operator-release-file-meta'
      const nameEl = document.createElement('span')
      nameEl.className = 'operator-release-file-name'
      nameEl.textContent = f.filename
      const subEl = document.createElement('span')
      subEl.className = 'operator-release-file-sub'
      subEl.textContent = `${f.path} · ${formatBytes(f.bytes)}`
      meta.append(nameEl, subEl)

      row.append(cb, meta)
      listEl.appendChild(row)
    })
  }

  function openOperatorReleaseModal() {
    if (!state.me?.isExplicitOperator || !state.activeProjectId) return
    const modal = el('operator-release-modal')
    if (!modal) return
    const errEl = el('operator-release-error')
    if (errEl) {
      errEl.textContent = ''
      errEl.classList.add('hidden')
    }
    const msgEl = el('operator-release-message')
    if (msgEl && !msgEl.value.trim()) {
      msgEl.value = ''
    }
    renderOperatorReleaseFileOptions()
    modal.classList.remove('hidden')
  }

  function closeOperatorReleaseModal() {
    el('operator-release-modal')?.classList.add('hidden')
  }

  async function handleOperatorUploadWorkingFiles(pickedFiles) {
    const list = Array.from(pickedFiles || []).filter(Boolean)
    if (!state.activeProjectId || !state.me?.isExplicitOperator || list.length === 0) return
    try {
      for (const file of list) {
        await api.uploadProjectFile(state.activeProjectId, file, null, { area: 'working' })
      }
      await ctx.refreshActiveProjectMeta()
      renderOperatorReleaseFileOptions()
      void refreshOperatorInbox()
      ctx.showToast(`已上传 ${list.length} 份内部草稿（客户不可见）`, 'ok', 3200)
    } catch (err) {
      ctx.showToast(err?.message || '上传内部草稿失败', 'warn')
    }
  }

  async function handleOperatorSubmitRelease(evt) {
    evt.preventDefault()
    if (!state.activeProjectId || !state.me?.isExplicitOperator) return
    const errEl = el('operator-release-error')
    const confirmBtn = el('btn-operator-release-confirm')
    errEl?.classList.add('hidden')

    const checkedIds = Array.from(
      document.querySelectorAll('#operator-release-file-list input[name="workingFileId"]:checked'),
    )
      .map((input) => input.value)
      .filter(Boolean)

    if (checkedIds.length === 0) {
      if (errEl) {
        errEl.textContent = '请至少勾选一份内部草稿文件再发布交付。'
        errEl.classList.remove('hidden')
      }
      return
    }

    const message = el('operator-release-message')?.value?.trim() || ''
    if (confirmBtn) {
      confirmBtn.disabled = true
      confirmBtn.textContent = '正在发布…'
    }
    try {
      const res = await api.publishOperatorRelease(state.activeProjectId, {
        workingFileIds: checkedIds,
        ...(message ? { message } : {}),
      })
      closeOperatorReleaseModal()
      if (el('operator-release-message')) el('operator-release-message').value = ''
      await ctx.refreshActiveProjectMeta({ syncEvents: true })
      void refreshOperatorInbox()
      const firstDelivered = Array.isArray(res?.deliveredFiles) ? res.deliveredFiles[0] : null
      if (firstDelivered && window.innerWidth >= 1024) {
        void ctx.openFileInWorkspaceCanvas(firstDelivered)
      }
      ctx.showToast(`已正式发布 ${res?.deliveredFiles?.length || checkedIds.length} 份交付成稿给客户`, 'ok', 3800)
    } catch (err) {
      if (errEl) {
        errEl.textContent = err?.message || '正式发布交付失败，请重试'
        errEl.classList.remove('hidden')
      }
    } finally {
      if (confirmBtn) {
        confirmBtn.disabled = false
        confirmBtn.textContent = '正式交付给客户'
      }
    }
  }

  function openOperatorAuthModal() {
    const modal = el('operator-auth-modal')
    const body = el('operator-auth-body')
    if (!modal || !body) return
    renderAccountSection(body, {
      me: state.me,
      definition: state.definition,
      projects: state.projects,
      credits: state.credits,
      billing: state.billing,
      onBindRegister: async (payload) => {
        await api.registerLocalAccount(payload)
        await ctx.refreshSessionData()
        if (state.definition?.spacePolicy?.workspaceAccess === 'operator_shared' && !state.me?.isOperator) {
          openOperatorAuthModal()
          throw new Error('当前账号未列入操作员白名单，请切换已授权的操作员账号登录')
        }
        modal.classList.add('hidden')
        await ctx.enterWorkroomSmart()
        ctx.showToast('操作员账号已注册并登录')
      },
      onLogin: async (payload) => {
        await api.loginLocalAccount(payload.username, payload.password)
        state.activeProjectId = null
        state.activeProject = null
        state.events = []
        state.annotations = []
        await ctx.refreshSessionData()
        if (state.definition?.spacePolicy?.workspaceAccess === 'operator_shared' && !state.me?.isOperator) {
          openOperatorAuthModal()
          throw new Error('当前账号未列入操作员白名单，请切换已授权的操作员账号登录')
        }
        modal.classList.add('hidden')
        await ctx.enterWorkroomSmart()
        ctx.showToast('操作员已登录')
      },
      onDevSession: async (payload) => {
        await api.createDevSession(payload.subject, payload.name)
        await ctx.refreshSessionData()
        if (state.definition?.spacePolicy?.workspaceAccess === 'operator_shared' && !state.me?.isOperator) {
          openOperatorAuthModal()
          throw new Error('当前账号未列入操作员白名单，请切换已授权的操作员账号登录')
        }
        modal.classList.add('hidden')
        await ctx.enterWorkroomSmart()
      },
      onLogout: async () => {
        await api.logout()
        await ctx.refreshSessionData()
        openOperatorAuthModal()
      },
      onOpenCredits: () => {},
    })
    modal.classList.remove('hidden')
  }

  function bindOperatorListeners() {
    el('btn-operator-release-close')?.addEventListener('click', closeOperatorReleaseModal)
    el('btn-operator-release-cancel')?.addEventListener('click', closeOperatorReleaseModal)
    el('operator-release-modal')?.addEventListener('click', (e) => {
      if (e.target === el('operator-release-modal')) closeOperatorReleaseModal()
    })
    el('btn-release-upload-working')?.addEventListener('click', () => {
      el('operator-working-file-input')?.click()
    })
    el('operator-working-file-input')?.addEventListener('change', (e) => {
      const picked = Array.from(e.target.files || [])
      e.target.value = ''
      if (picked.length > 0) void handleOperatorUploadWorkingFiles(picked)
    })
    el('operator-release-form')?.addEventListener('submit', (e) => void handleOperatorSubmitRelease(e))

    el('btn-operator-auth-close')?.addEventListener('click', () => {
      el('operator-auth-modal')?.classList.add('hidden')
    })
    el('operator-auth-modal')?.addEventListener('click', (e) => {
      if (e.target === el('operator-auth-modal')) {
        el('operator-auth-modal')?.classList.add('hidden')
      }
    })
    el('btn-ops-open-login')?.addEventListener('click', () => {
      openOperatorAuthModal()
    })
    el('btn-ops-refresh-queue')?.addEventListener('click', () => {
      void ctx.refreshSessionData().then(() => ctx.enterWorkroomSmart())
    })
  }

  return {
    refreshOperatorInbox,
    renderConciergeManualBanner,
    renderOperatorControlBar,
    handleOperatorToggleReleaseMode,
    openOperatorReleaseModal,
    closeOperatorReleaseModal,
    handleOperatorUploadWorkingFiles,
    handleOperatorSubmitRelease,
    openOperatorAuthModal,
    bindOperatorListeners,
  }
}
