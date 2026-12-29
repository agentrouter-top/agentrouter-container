import { applyStorefrontBrandDom, resolveRecipeBranding } from '../modules/oidc-link-helper.js'
import { resolveSigninConfig } from '../modules/signin-interface.js'
export { resolveRecipeBranding }
// Shared shell UI utilities: DOM lookup, staged-file session persistence, AI/quota gate modals,
// URL sync, toasts/banners, drawers, topbar account pill, branding, quota surfaces & timeline focus.

import * as api from '../modules/api.js'
import { createV5ShellController } from '../features/v5-shell/index.js'
import { ensureSheetCanvasCssLoaded } from '../modules/boot-fastpath.js'
import { renderQuotaBanner, renderQuotaDrawerSection } from '../modules/quota.js'
import {
  computeFrontdeskWaiting,
  formatYuanShort,
  getPreviewFiles,
  getPreviewProject,
  getUsageSummary,
  isBillingEnabled,
  isManualReleaseProject,
  isPaygContainer,
  isZeroCostContainer,
  state,
} from '../modules/state.js'
import { renderFrontdeskStatus } from '../modules/studio-status.js'
import { countVisibleProjectFiles } from '../modules/workspace-canvas.js'

export const el = (id) => document.getElementById(id)

export const LAST_PROJECT_STORAGE_KEY = 'ar_last_active_project_id'
export const STAGED_FILES_STORAGE_KEY = 'ar_staged_files_v1'

export const TIMELINE_ANNOTATION_STATUS_LABELS = {
  open: '待处理',
  triaged: '已受理',
  in_progress: '修订中',
  resolved: '已解决',
  dismissed: '已忽略',
}

export function hydrateStagedFilesFromSession() {
  try {
    const raw = window.sessionStorage?.getItem(STAGED_FILES_STORAGE_KEY)
    if (!raw) return
    const parsed = JSON.parse(raw)
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      state.stagedFilesByProject = parsed
    }
  } catch {
    // ignore storage errors
  }
}

export function persistStagedFilesToSession() {
  try {
    window.sessionStorage?.setItem(
      STAGED_FILES_STORAGE_KEY,
      JSON.stringify(state.stagedFilesByProject || {}),
    )
  } catch {
    // ignore storage errors
  }
}

export function stageUploadedFilesForProject(projectId, uploadedFiles) {
  if (!projectId || !Array.isArray(uploadedFiles) || uploadedFiles.length === 0) return
  const existing = Array.isArray(state.stagedFilesByProject[projectId])
    ? [...state.stagedFilesByProject[projectId]]
    : []
  const seen = new Set(existing.map((f) => f.id))
  for (const f of uploadedFiles) {
    if (!f?.id || seen.has(f.id)) continue
    seen.add(f.id)
    existing.push({
      id: f.id,
      filename: f.filename || f.path || f.id,
      bytes: Number(f.bytes || 0),
      area: f.area || 'inputs',
    })
  }
  state.stagedFilesByProject[projectId] = existing
  persistStagedFilesToSession()
}

export function clearStagedFilesForProject(projectId) {
  if (!projectId) return
  if (state.stagedFilesByProject && state.stagedFilesByProject[projectId]) {
    delete state.stagedFilesByProject[projectId]
    persistStagedFilesToSession()
  }
}

export function isAiGateOrCircuitBreakerError(err) {
  const code = err?.code
  return (
    code === 'AI_ACCESS_REQUIRES_INVITE' ||
    code === 'CONCURRENT_TURN_ACTIVE' ||
    code === 'RATE_LIMIT_EXCEEDED' ||
    code === 'DAILY_QUOTA_EXCEEDED' ||
    code === 'SITE_DAILY_BUDGET_REACHED'
  )
}

export function isQuotaGateError(err) {
  const code = err?.code
  return (
    code === 'member_monthly_limit_reached' ||
    code === 'project_quota_hard_cap' ||
    code === 'insufficient_credits_for_quota' ||
    code === 'insufficient_credits_for_overage' ||
    code === 'insufficient_credits' ||
    code === 'member_disabled'
  )
}

export function stripInviteQueryParam() {
  if (typeof window === 'undefined' || !window.history?.replaceState) return
  try {
    const url = new URL(window.location.href)
    if (url.searchParams.has('invite')) {
      url.searchParams.delete('invite')
      window.history.replaceState({}, '', `${url.pathname}${url.search}${url.hash}`)
    }
  } catch {
    // ignore
  }
}

export function closeAiGateModal() {
  el('ai-gate-modal')?.classList.add('hidden')
}

export function getAnnotationList() {
  if (!Array.isArray(state.annotations)) state.annotations = []
  return state.annotations
}

export function upsertProjectAnnotation(annotation) {
  if (!annotation || !annotation.id) return
  const list = getAnnotationList()
  const idx = list.findIndex((a) => a.id === annotation.id)
  if (idx >= 0) {
    list[idx] = annotation
  } else {
    list.push(annotation)
  }
}

export function resolveAnnotationPresetTone(presetId) {
  const presets = state.definition?.annotationPresets || []
  const hit = presets.find((p) => p.id === presetId)
  if (hit?.tone) return hit.tone
  if (presetId === 'verify' || presetId === 'verify_fact') return 'warn'
  if (presetId === 'flag_risk' || presetId === 'risk_flag') return 'danger'
  if (presetId === 'approve' || presetId === 'confirm_ok') return 'success'
  if (presetId === 'need_evidence') return 'neutral'
  return 'accent'
}

export function rememberActiveProjectId(projectId) {
  try {
    if (projectId) localStorage.setItem(LAST_PROJECT_STORAGE_KEY, projectId)
    else localStorage.removeItem(LAST_PROJECT_STORAGE_KEY)
  } catch {
    // ignore storage errors in restricted WebViews
  }
}

export function loadRememberedProjectId() {
  try {
    return localStorage.getItem(LAST_PROJECT_STORAGE_KEY) || null
  } catch {
    return null
  }
}

export function formatUploadBatchLabel(names = []) {
  const clean = names.filter(Boolean)
  if (clean.length === 0) return ''
  if (clean.length === 1) return clean[0]
  return `${clean[0]} 等 ${clean.length} 个文件`
}

export function createShellUi(ctx) {
  let timelineFocusTimer = null
  let lastToastMessage = ''
  let lastToastAt = 0
  let spaceNoticeTimer = null
  let topbarSpacePulseTimer = null
  const v5Shell = createV5ShellController(ctx, {
    onReloadForUpdate: (...args) => {
      if (typeof ctx.reloadPreservingWorkspaceState === 'function') {
        ctx.reloadPreservingWorkspaceState(...args)
      } else {
        window.location.reload()
      }
    },
  })

  function syncV5Shell() {
    v5Shell.sync()
  }

  function openIdentityDialog(mode = 'login', opts = {}) {
    v5Shell.openIdentityDialog(mode, opts)
  }

  function openAiGateModal(message = '') {
    const modal = el('ai-gate-modal')
    if (!modal) return
    const desc = el('ai-gate-desc')
    if (desc && message) {
      desc.textContent = message
    }
    const errEl = el('ai-gate-error')
    if (errEl) {
      errEl.textContent = ''
      errEl.classList.add('hidden')
    }
    modal.classList.remove('hidden')
    const codeInput = el('ai-gate-code-input')
    if (codeInput) {
      codeInput.value = ctx.pendingInviteCode || ''
      setTimeout(() => codeInput.focus(), 40)
    }
  }

  async function ensureAiAccessBeforeAction() {
    if (!state.me?.authenticated && state.me?.authMode === 'oidc') { openIdentityDialog('login'); return false }
    if (!state.me?.aiAccess || state.me.aiAccess.allowed !== false) {
      return true
    }
    if (ctx.pendingInviteCode) {
      try {
        await ctx.ensureGuestAuthenticated()
        const res = await api.redeemInviteCode(ctx.pendingInviteCode)
        if (state.me && res?.aiAccess) {
          state.me.aiAccess = res.aiAccess
        }
        ctx.pendingInviteCode = ''
        stripInviteQueryParam()
        el('drop-intake-invite-pill')?.classList.add('hidden')
        if (state.me?.aiAccess?.allowed !== false) {
          showToast('邀请码已自动生效，权限已解锁', 'ok', 3400)
          return true
        }
      } catch (err) {
        openAiGateModal(err?.message || '邀请码无效或已过期')
        const errEl = el('ai-gate-error')
        if (errEl && err?.message) {
          errEl.textContent = err.message
          errEl.classList.remove('hidden')
        }
        return false
      }
    }
    openAiGateModal(
      state.me?.isGuest
        ? '当前工作空间仅向已登录授权账号或受邀用户开放协作，请先登录账号或输入邀请码。'
        : '当前账号尚未开通协作权限，请输入邀请码或完成账户充值后继续使用。',
    )
    return false
  }

  const timeline = {
    focusEvent(seq) {
      const targetSeq = Number(seq)
      if (!Number.isFinite(targetSeq) || targetSeq <= 0) return false
      if (window.innerWidth < 1024 && ctx.workspaceCanvas?.isOpen()) {
        ctx.workspaceCanvas.close()
      }
      const rowEl = document.querySelector(`#timeline [data-event-seq="${targetSeq}"]`)
      if (!rowEl) return false
      rowEl.scrollIntoView({ behavior: 'smooth', block: 'center' })
      rowEl.classList.remove('is-timeline-focus')
      void rowEl.offsetWidth
      rowEl.classList.add('is-timeline-focus')
      if (timelineFocusTimer) clearTimeout(timelineFocusTimer)
      timelineFocusTimer = setTimeout(() => {
        rowEl.classList.remove('is-timeline-focus')
      }, 2000)
      return true
    },
  }

  function showToast(message, tone = 'info', durationMs = 2800) {
    const toast = el('studio-toast')
    if (!toast || !message) return
    const now = Date.now()
    if (message === lastToastMessage && now - lastToastAt < 1800) {
      return
    }
    lastToastMessage = message
    lastToastAt = now
    if (state.toastTimer) {
      clearTimeout(state.toastTimer)
      state.toastTimer = null
    }
    toast.textContent = message
    toast.classList.remove('hidden', 'warn')
    if (tone === 'warn') toast.classList.add('warn')
    state.toastTimer = setTimeout(() => {
      toast.classList.add('hidden')
    }, durationMs)
  }

  function showBanner(message, tone = 'info') {
    const banner = el('workroom-banner')
    if (!banner) return
    if (!message) {
      banner.classList.add('hidden')
      banner.classList.remove('ok', 'error')
      banner.textContent = ''
      return
    }
    banner.textContent = message
    banner.classList.remove('hidden', 'ok', 'error')
    if (tone === 'ok') banner.classList.add('ok')
    else if (tone === 'error') banner.classList.add('error')
  }

  function syncSpaceDrawerTriggers(isOpen) {
    const topBtn = el('btn-studio-drawer')
    if (topBtn) {
      topBtn.classList.toggle('is-active', Boolean(isOpen))
      topBtn.setAttribute('aria-expanded', String(Boolean(isOpen)))
    }
    ctx.workspaceCanvas?.setSpaceDrawerOpen?.(Boolean(isOpen))
  }

  function updateSpaceTriggerBadges() {
    const count = state.viewMode === 'workroom' ? countVisibleProjectFiles(getPreviewFiles()) : 0
    const countEl = el('topbar-space-count')
    if (countEl) {
      if (count > 0) {
        countEl.textContent = String(count)
        countEl.classList.remove('hidden')
      } else {
        countEl.textContent = ''
        countEl.classList.add('hidden')
      }
    }
    ctx.workspaceCanvas?.syncSpaceCount?.()
  }

  function pulseSpaceTriggerBadges() {
    updateSpaceTriggerBadges()
    const topBtn = el('btn-studio-drawer')
    if (topBtn) {
      topBtn.classList.remove('is-just-dropped')
      void topBtn.offsetWidth
      topBtn.classList.add('is-just-dropped')
      if (topbarSpacePulseTimer) clearTimeout(topbarSpacePulseTimer)
      topbarSpacePulseTimer = setTimeout(() => {
        topBtn.classList.remove('is-just-dropped')
        topbarSpacePulseTimer = null
      }, 1700)
    }
    ctx.workspaceCanvas?.pulseSpaceBadge?.()
  }

  function showSpaceUploadNotice(message, { tone = 'ok', autoHideMs = 3400 } = {}) {
    const notice = el('space-upload-notice')
    if (!notice) return
    if (spaceNoticeTimer) {
      clearTimeout(spaceNoticeTimer)
      spaceNoticeTimer = null
    }
    if (!message) {
      notice.classList.add('hidden')
      notice.classList.remove('is-uploading', 'is-warn', 'is-ok')
      notice.textContent = ''
      return
    }
    notice.replaceChildren()
    const dot = document.createElement('span')
    dot.className = 'space-upload-notice-dot'
    dot.setAttribute('aria-hidden', 'true')
    const text = document.createElement('span')
    text.className = 'space-upload-notice-text'
    text.textContent = message
    notice.append(dot, text)
    notice.classList.remove('hidden', 'is-uploading', 'is-warn', 'is-ok')
    notice.classList.add(
      tone === 'warn' ? 'is-warn' : tone === 'uploading' ? 'is-uploading' : 'is-ok',
    )
    if (autoHideMs > 0) {
      spaceNoticeTimer = setTimeout(() => {
        notice.classList.add('hidden')
        spaceNoticeTimer = null
      }, autoHideMs)
    }
  }

  function isStudioDrawerOpen() {
    const drawer = el('drawer-studio')
    return Boolean(drawer && !drawer.classList.contains('hidden'))
  }

  function closeAllDrawers() {
    el('drawer-projects')?.classList.add('hidden')
    el('drawer-studio')?.classList.add('hidden')
    el('drawer-account')?.classList.add('hidden')
    el('drawer-backdrop')?.classList.add('hidden')
    syncSpaceDrawerTriggers(false)
  }

  function openDrawer(drawerId) {
    closeAllDrawers()
    el('studio-toast')?.classList.add('hidden')
    el(drawerId)?.classList.remove('hidden')
    el('drawer-backdrop')?.classList.remove('hidden')
    syncSpaceDrawerTriggers(drawerId === 'drawer-studio')
  }

  function renderQuotaSurfaces() {
    if (!isBillingEnabled(state.definition)) {
      el('quota-banner')?.classList.add('hidden')
      el('studio-quota-section')?.classList.add('hidden')
      return
    }
    const activeProj = state.activeProject
    const usageSummary = activeProj ? getUsageSummary(activeProj) : null
    const suppressQuotaBanner = isManualReleaseProject(activeProj)
    renderQuotaBanner(el('quota-banner'), {
      project: state.viewMode === 'workroom' && !suppressQuotaBanner ? activeProj : null,
      usageSummary: state.viewMode === 'workroom' && !suppressQuotaBanner ? usageSummary : null,
      definition: state.definition,
      billing: state.billing,
      onOpenUsageDetails: () => ctx.openStudioProgressDrawer('project'),
      onOpenCredits: (tab) => ctx.openCreditsModal(tab || 'wallet'),
    })
    renderQuotaDrawerSection(el('studio-quota-section'), {
      project: activeProj,
      usageSummary,
      definition: state.definition,
      onOpenCredits: (tab) => {
        closeAllDrawers()
        ctx.openCreditsModal(tab || 'wallet')
      },
    })
    ctx.financeStorefront?.adaptWorkroomChrome({ project: activeProj, studioStatus: state.studioStatus })
    ctx.financeStorefront?.adaptDrawerDom({
      project: activeProj,
      studioStatus: state.studioStatus,
      usageSummary,
    })
  }

  function syncWorkroomTopbarVisibility(def = state.definition) {
    const storefrontEnabled = def?.canvasPolicy?.storefrontEnabled !== false
    const isWorkroom = state.viewMode === 'workroom'
    const isReturningLoggedIn = Boolean(state.me?.authenticated && !state.me?.isGuest)
    if (typeof document !== 'undefined' && document.body?.classList) {
      document.body.classList.toggle('is-operator-mode', Boolean(state.me?.isExplicitOperator))
      document.body.classList.toggle('is-single-conversation', isWorkroom)
    }

    // Hide noisy `< 案例展厅` in topbar for logged-in returning users inside a workroom
    // (accessible cleanly from the left drawer `#btn-drawer-back-storefront` instead).
    const hideBackInTopbar = !storefrontEnabled || (isWorkroom && isReturningLoggedIn)
    el('btn-back-storefront')?.classList.toggle('hidden', hideBackInTopbar)
    el('drawer-projects-footer')?.classList.toggle('hidden', !storefrontEnabled)

    // Hide redundant topbar `快捷上传` inside workroom (full-page drag-drop + paperclip + Space drawer already cover upload)
    const noIntakeFields = Array.isArray(def?.intake?.fields) && def.intake.fields.length === 0
    const hideQuickUpload = isWorkroom || (!storefrontEnabled && noIntakeFields)
    el('btn-quick-upload')?.classList.toggle('hidden', hideQuickUpload)
    syncV5Shell()
  }

  function updateOpenCanvasButton() {
    const btn = el('btn-open-canvas')
    if (btn) {
      const shouldShow = state.viewMode === 'workroom' && Boolean(getPreviewProject() || state.activeProject)
      btn.classList.toggle('hidden', !shouldShow)
      btn.classList.toggle('is-active', Boolean(ctx.workspaceCanvas?.isOpen()))
    }
    syncWorkroomTopbarVisibility()
  }

  function openFileInWorkspaceCanvas(fileOrId, options = {}) {
    if (!ctx.workspaceCanvas) return
    closeAllDrawers()
    void ctx.workspaceCanvas.openFile(fileOrId, options)
  }

  function applyBranding(def) {
    const { storefrontEnabled, fullTitle, wordmark, shortBrand } = resolveRecipeBranding(def)
    document.title = fullTitle
    if (def?.branding?.locale) {
      document.documentElement.lang = def.branding.locale
    }
    if (typeof document !== 'undefined' && document.body) {
      document.body.dataset.canvasPlugin = def?.canvasPluginId || ''
      document.body.dataset.storefrontEnabled = String(storefrontEnabled)
      const isSheetRecipe = def?.canvasPluginId === 'sheet' || def?.canvasPluginId === 'sheet-canvas'
      document.body.classList.toggle('recipe-sheet', isSheetRecipe)
      if (isSheetRecipe) {
        ensureSheetCanvasCssLoaded(document)
      }
    }

    syncWorkroomTopbarVisibility(def)

    applyStorefrontBrandDom(document, def)

    const brandTitle = el('brand-title')
    if (brandTitle) brandTitle.textContent = fullTitle

    const v5BrandBtn = el('v5-topbar-brand')
    if (v5BrandBtn) {
      v5BrandBtn.setAttribute?.('aria-label', `${shortBrand}首页`)
      const v5BrandName = v5BrandBtn.querySelector?.('.v5-brand-name')
      if (v5BrandName) v5BrandName.textContent = shortBrand
    }

    const billingEnabled = isBillingEnabled(def)
    const zeroCost = isZeroCostContainer(def) && !isPaygContainer(def)
    const lockBtn = el('btn-composer-lock')
    if (lockBtn) {
      const labelText = !billingEnabled
        ? '确认后可上传文件'
        : zeroCost
          ? '确认方案后可传文件'
          : '付款后可传文件'
      lockBtn.title = labelText
      lockBtn.setAttribute('aria-label', labelText)
    }
    ctx.financeStorefront?.applyDefinition(def)
  }

  function setAccountPillSplit(lbl, prefix, suffix) {
    lbl.textContent = ''
    const preEl = document.createElement('span')
    preEl.className = 'account-pill-prefix'
    preEl.textContent = `${prefix} · `
    const balEl = document.createElement('span')
    balEl.className = 'account-pill-balance'
    balEl.textContent = suffix
    lbl.append(preEl, balEl)
  }

  function renderTopbarAccountPill() {
    const lbl = el('account-pill-label')
    if (!lbl) return
    const isOperatorShared = state.definition?.spacePolicy?.workspaceAccess === 'operator_shared'
    if (!state.me?.authenticated) {
      lbl.textContent = isOperatorShared ? '操作员登录' : '登录 / 账户'
      return
    }
    if (!isBillingEnabled(state.definition)) {
      lbl.textContent = state.me.isGuest
        ? (isOperatorShared ? '受限访客' : '体验账户')
        : state.me.name || state.me.subject || '已登录操作员'
      return
    }
    const activeAcc = state.billing?.activeAccount
    const cpy = state.billing?.creditsPerYuan || state.credits?.account?.creditsPerYuan || 100
    if (activeAcc) {
      const sub = activeAcc.activeSubscription
      const hasPass = Boolean(sub && Number(sub.monthlyTokensRemaining || 0) > 0)
      const yuan = formatYuanShort(activeAcc.balanceCredits, cpy)
      if (activeAcc.type === 'organization') {
        const shortOrg = activeAcc.name.length > 6 ? `${activeAcc.name.slice(0, 6)}…` : activeAcc.name
        setAccountPillSplit(lbl, `企业·${shortOrg}`, hasPass ? '月卡' : yuan)
        return
      }
      const baseName = state.me.isGuest ? '体验账户' : state.me.name || '账户'
      setAccountPillSplit(lbl, baseName, hasPass ? '月卡' : yuan)
      return
    }
    if (isZeroCostContainer(state.definition) && !isPaygContainer(state.definition)) {
      lbl.textContent = state.me.isGuest ? '体验账户' : state.me.name || '我的账户'
      return
    }
    if (state.credits?.account) {
      const yuan = formatYuanShort(state.credits.account.balanceCredits, cpy)
      const baseName = state.me.isGuest ? '体验账户' : state.me.name || '账户'
      setAccountPillSplit(lbl, baseName, yuan)
      return
    }
    lbl.textContent = state.me.isGuest ? '体验账户' : state.me.name || '我的账户'
    syncV5Shell()
  }

  function refreshFrontdeskIndicator() {
    const waiting =
      computeFrontdeskWaiting(state.events, ctx.sendingMessage, state.activeProject) ||
      (!isManualReleaseProject(state.activeProject) && state.awaitingFrontdesk)
    renderFrontdeskStatus(el('frontdesk-status-pill'), {
      awaitingFrontdesk: waiting,
      project: state.activeProject,
      defaultManualMode: state.me?.deliveryReleaseMode === 'manual_release',
    })
  }

  function bindShellUiListeners() {
    v5Shell.mount()
    el('btn-projects-drawer')?.addEventListener('click', () => {
      ctx.refreshAccountAndProjectDrawers()
      openDrawer('drawer-projects')
    })
    el('btn-close-projects')?.addEventListener('click', closeAllDrawers)
    el('btn-drawer-back-storefront')?.addEventListener('click', () => {
      closeAllDrawers()
      if (typeof ctx.returnToStorefrontLayer === 'function') {
        void ctx.returnToStorefrontLayer()
      } else {
        el('btn-back-storefront')?.click()
      }
    })

    el('btn-studio-drawer')?.addEventListener('click', () => ctx.toggleStudioProgressDrawer('project'))
    el('btn-close-studio')?.addEventListener('click', closeAllDrawers)

    el('btn-open-canvas')?.addEventListener('click', () => {
      if (!ctx.workspaceCanvas) return
      if (ctx.workspaceCanvas.isOpen()) {
        ctx.workspaceCanvas.close()
      } else {
        const target = ctx.workspaceCanvas.getDefaultOpenFile()
        if (target) {
          openFileInWorkspaceCanvas(target)
        } else {
          // Never randomly open raw `inputs/` files as deliverables — show calm editorial empty state
          closeAllDrawers()
          ctx.workspaceCanvas.openEmptyProjectPreview?.(getPreviewProject() || state.activeProject)
          ctx.renderCanvasProjectTabs?.()
        }
      }
    })

    el('btn-account-drawer')?.addEventListener('click', () => {
      void ctx.ensureVaultItemsLoaded?.()
      ctx.refreshAccountAndProjectDrawers()
      openDrawer('drawer-account')
    })
    el('btn-close-account')?.addEventListener('click', closeAllDrawers)
    el('drawer-backdrop')?.addEventListener('click', closeAllDrawers)

    document.addEventListener('keydown', (e) => {
      if (e.key !== 'Escape') return
      if (document.getElementById('export-guard-dialog')) return
      const opReleaseModal = el('operator-release-modal')
      if (opReleaseModal && !opReleaseModal.classList.contains('hidden')) {
        ctx.closeOperatorReleaseModal()
        e.preventDefault()
        return
      }
      const aiGateModal = el('ai-gate-modal')
      if (aiGateModal && !aiGateModal.classList.contains('hidden')) {
        closeAiGateModal()
        e.preventDefault()
        return
      }
      const opAuthModal = el('operator-auth-modal')
      if (opAuthModal && !opAuthModal.classList.contains('hidden')) {
        opAuthModal.classList.add('hidden')
        e.preventDefault()
        return
      }
      const creditsModal = el('credits-modal')
      if (creditsModal && !creditsModal.classList.contains('hidden')) {
        creditsModal.classList.add('hidden')
        e.preventDefault()
        return
      }
      const anyDrawerOpen =
        !el('drawer-studio')?.classList.contains('hidden') ||
        !el('drawer-projects')?.classList.contains('hidden') ||
        !el('drawer-account')?.classList.contains('hidden')
      if (anyDrawerOpen) {
        e.preventDefault()
        closeAllDrawers()
      }
    })

    // AI Access / Invite Gate Modal bindings
    el('btn-ai-gate-close')?.addEventListener('click', closeAiGateModal)
    el('ai-gate-modal')?.addEventListener('click', (e) => {
      if (e.target === el('ai-gate-modal')) {
        closeAiGateModal()
      }
    })
    el('ai-gate-invite-form')?.addEventListener('submit', async (e) => {
      e.preventDefault()
      const codeInput = el('ai-gate-code-input')
      const errEl = el('ai-gate-error')
      const redeemBtn = el('btn-ai-gate-redeem')
      const code = String(codeInput?.value || '').trim()
      if (!code) return
      if (errEl) {
        errEl.textContent = ''
        errEl.classList.add('hidden')
      }
      if (redeemBtn) redeemBtn.disabled = true
      try {
        await ctx.ensureGuestAuthenticated()
        const res = await api.redeemInviteCode(code)
        if (state.me && res?.aiAccess) {
          state.me.aiAccess = res.aiAccess
        }
        ctx.pendingInviteCode = ''
        stripInviteQueryParam()
        el('drop-intake-invite-pill')?.classList.add('hidden')
        closeAiGateModal()
        await ctx.refreshSessionData()
        showToast('邀请码已生效，权限已解锁', 'ok', 4200)
        const chatInput = el('chat-input')
        if (chatInput && !chatInput.disabled) {
          chatInput.focus()
        }
      } catch (err) {
        if (errEl) {
          errEl.textContent = err?.message || '邀请码兑换失败，请重试'
          errEl.classList.remove('hidden')
        }
      } finally {
        if (redeemBtn) redeemBtn.disabled = false
      }
    })
    el('btn-ai-gate-signin')?.addEventListener('click', () => {
      closeAiGateModal()
      openIdentityDialog('login')
    })
    el('oidc-login-link')?.addEventListener('click', (e) => {
      if (resolveSigninConfig(state.me).enabled) {
        e.preventDefault?.()
        openIdentityDialog('login')
      }
    })
  }

  return {
    v5Shell,
    syncV5Shell,
    openIdentityDialog,
    timeline,
    openAiGateModal,
    closeAiGateModal,
    ensureAiAccessBeforeAction,
    showToast,
    showBanner,
    syncSpaceDrawerTriggers,
    updateSpaceTriggerBadges,
    pulseSpaceTriggerBadges,
    showSpaceUploadNotice,
    isStudioDrawerOpen,
    closeAllDrawers,
    openDrawer,
    renderQuotaSurfaces,
    syncWorkroomTopbarVisibility,
    updateOpenCanvasButton,
    openFileInWorkspaceCanvas,
    applyBranding,
    renderTopbarAccountPill,
    refreshFrontdeskIndicator,
    bindShellUiListeners,
  }
}
