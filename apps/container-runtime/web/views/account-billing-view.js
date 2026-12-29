import { resolveSigninConfig, signOutUnifiedSession } from '../modules/signin-interface.js'
// Account & Project Switcher Drawers, Session Refresh, Unified Billing Modal, Vault Forms & Returning Topup Check.

import * as api from '../modules/api.js'
import {
  renderAccountSection,
  renderProjectSwitcher,
  renderVaultContent,
} from '../modules/account-drawer.js'
import { renderUnifiedBillingModal } from '../modules/billing-modal.js'
import {
  formatYuanShort,
  getPreviewProjectId,
  isBillingEnabled,
  markPreviewProjectUpdated,
  state,
} from '../modules/state.js'
import { el } from './shell-ui.js'
import { isDocStudioBlankProjectSupported } from './welcome-view.js'

export function createAccountBillingView(ctx) {
  const knownProjectVersions = new Map()

  function syncProjectListAndFreshness(projectsRes) {
    const nextList = Array.isArray(projectsRes?.projects) ? projectsRes.projects : []
    const hadSnapshot = knownProjectVersions.size > 0
    const activePreviewId = getPreviewProjectId()
    for (const p of nextList) {
      if (!p?.id) continue
      const sig = `${p.updatedAt || ''}:${Number(p.lastEventSeq || 0)}:${p.status || ''}`
      const prevSig = knownProjectVersions.get(p.id)
      if (hadSnapshot && prevSig && prevSig !== sig && p.id !== activePreviewId && !p.archivedAt) {
        markPreviewProjectUpdated(p.id)
      }
      knownProjectVersions.set(p.id, sig)
    }
    state.projects = nextList
    if (projectsRes && 'projectQuota' in projectsRes) {
      state.projectQuota = projectsRes.projectQuota || null
    }
  }

  function resetProjectContextState() {
    knownProjectVersions.clear()
    state.activeProjectId = null
    state.activeProject = null
    state.chatProjectId = null
    state.chatProject = null
    state.previewProjectId = null
    state.previewProject = null
    state.previewFiles = []
    state.previewAnnotations = []
    state.previewMasterDoc = null
    state.previewShowArchived = false
    state.previewUpdatedProjectIds = {}
    state.previewLimitError = null
    state.projectQuota = null
    state.events = []
    state.annotations = []
  }

  function refreshAccountAndProjectDrawers() {
    const sharedCount =
      (state.sharedSpaces?.studioFiles?.length || 0) +
      (state.sharedSpaces?.customerFiles?.length || 0)
    ctx.syncDropIntakeFooterLinks()
    renderProjectSwitcher(el('projects-drawer-body'), {
      projects: state.projects,
      operatorProjects: state.operatorProjects,
      activeProjectId: state.activeProjectId,
      me: state.me,
      activeTab: state.projectDrawerTab,
      searchQuery: state.projectDrawerSearch,
      statusFilter: state.projectDrawerStatusFilter,
      definition: state.definition,
      sharedCount,
      onSelectProject: (projectId) => {
        ctx.closeAllDrawers()
        void ctx.openProject(projectId)
      },
      onSelectDrawerTab: (nextTab) => {
        state.projectDrawerTab = nextTab === 'inbox' ? 'inbox' : 'mine'
        state.projectDrawerSearch = ''
        state.projectDrawerStatusFilter = 'all'
        refreshAccountAndProjectDrawers()
        if (state.projectDrawerTab === 'inbox') {
          void ctx.refreshOperatorInbox()
        }
      },
      onSearchChange: (q) => {
        state.projectDrawerSearch = q
      },
      onStatusFilterChange: (f) => {
        state.projectDrawerStatusFilter = f
      },
      onRefreshOperatorInbox: () => {
        void ctx.refreshOperatorInbox().then(() => ctx.showToast('客户收件箱已刷新'))
      },
      onNewConsult: () => {
        ctx.closeAllDrawers()
        if (state.me?.deliveryReleaseMode === 'manual_release' && isDocStudioBlankProjectSupported()) {
          void ctx.openDropIntakeView()
        } else {
          void ctx.startFreshConsultationView()
        }
      },
      onNewBlankProject: () => {
        ctx.closeAllDrawers()
        void ctx.startBlankProject()
      },
      onOpenQuickUpload: () => {
        ctx.closeAllDrawers()
        ctx.openQuickUploadView()
      },
      onOpenSharedSpace: () => {
        ctx.closeAllDrawers()
        ctx.openStudioProgressDrawer('shared')
      },
      onRefreshProjects: () => {
        void refreshProjectsOnly().then(() => {
          if (state.projects.length > 0 && !state.activeProjectId) {
            ctx.closeAllDrawers()
            void ctx.openProject(state.projects[0].id)
          }
        })
      },
    })

    renderAccountSection(el('account-drawer-section'), {
      me: state.me,
      definition: state.definition,
      projects: state.projects,
      credits: state.credits,
      billing: state.billing,
      onBindRegister: async (payload) => {
        await api.registerLocalAccount(payload)
        ctx.showToast(
          state.definition?.spacePolicy?.workspaceAccess === 'operator_shared'
            ? '操作员账号已注册并登录'
            : '账号绑定成功，您的历史记录与文件已保留',
        )
        await refreshSessionData()
        refreshAccountAndProjectDrawers()
        if (state.definition?.spacePolicy?.workspaceAccess === 'operator_shared') {
          ctx.closeAllDrawers()
          await ctx.enterWorkroomSmart()
        }
      },
      onLogin: async (payload) => {
        await api.loginLocalAccount(payload.username, payload.password)
        resetProjectContextState()
        ctx.closeAllDrawers()
        await refreshSessionData()
        if (state.projects.length > 0) {
          await ctx.openProject(state.projects[0].id)
        } else {
          void ctx.startFreshConsultationView()
        }
        ctx.showToast('已切换到您的账号')
      },
      onDevSession: async (payload) => {
        await api.createDevSession(payload.subject, payload.name)
        resetProjectContextState()
        ctx.closeAllDrawers()
        await refreshSessionData()
        if (state.projects.length > 0) {
          await ctx.openProject(state.projects[0].id)
        } else {
          void ctx.startFreshConsultationView()
        }
      },
      onLogout: async () => {
        await signOutUnifiedSession({ me: state.me })
        await api.logout()
        resetProjectContextState()
        state.projects = []
        state.operatorProjects = []
        state.projectDrawerTab = 'mine'
        state.credits = null
        state.billing = null
        state.orgUsage = null
        state.selectedOrgId = null
        state.vaultProfiles = []
        state.vaultItems = []
        state.sharedSpaces = { studioFiles: [], customerFiles: [] }
        ctx.workspaceCanvas?.setSharedSpaces(state.sharedSpaces)
        ctx.closeAllDrawers()
        await refreshSessionData()
        if (state.me?.authMode === 'oidc' && !state.me?.authenticated) {
          ctx.setViewMode('oidc-gate')
          if (resolveSigninConfig(state.me).enabled) ctx.openIdentityDialog?.('login')
        } else {
          void ctx.startFreshConsultationView()
        }
      },
      onOpenIdentityDialog: (mode) => {
        ctx.closeAllDrawers()
        ctx.openIdentityDialog?.(mode || 'login')
      },
      onOpenCredits: (tab) => {
        ctx.closeAllDrawers()
        void openCreditsModal(tab || 'wallet')
      },
    })

    const vaultSection = el('vault-drawer-section')
    if (vaultSection) {
      vaultSection.classList.toggle('hidden', !state.me?.authenticated)
      if (state.me?.authenticated) {
        const vaultLabel =
          state.definition?.vaultSchema?.profileLabel ||
          state.definition?.intake?.vaultMount?.label ||
          '企业资料库'
        const vt = el('vault-drawer-title')
        if (vt) vt.textContent = vaultLabel
        renderVaultContent({
          definition: state.definition,
          vaultProfiles: state.vaultProfiles,
          vaultItems: state.vaultItems,
          selectedVaultProfileId: state.selectedVaultProfileId,
          profileSelectEl: el('vault-profile-select'),
          itemsListEl: el('vault-items-list'),
          categorySelectEl: el('vault-item-category'),
          categoryTextEl: el('vault-item-category-text'),
        })
      }
    }
  }

  async function ensureVaultItemsLoaded({ force = false } = {}) {
    if (!state.me?.authenticated) return []
    const profileId = state.selectedVaultProfileId
    if (!profileId) {
      state.vaultItems = []
      return []
    }
    if (!force && state.__vaultItemsProfileId === profileId && Array.isArray(state.vaultItems)) {
      return state.vaultItems
    }
    try {
      const itemsRes = await api.listVaultItems(profileId)
      state.vaultItems = itemsRes.items || []
      state.__vaultItemsProfileId = profileId
      refreshAccountAndProjectDrawers()
      return state.vaultItems
    } catch {
      state.vaultItems = []
      return []
    }
  }

  async function hydrateSecondarySessionData({ includeVaultItems = false, includePersonalSpace = false } = {}) {
    const isOperatorShared = state.definition?.spacePolicy?.workspaceAccess === 'operator_shared'
    const billingEnabled = isBillingEnabled(state.definition)
    if (!state.me?.authenticated || (isOperatorShared && (state.me.isGuest || !state.me.isOperator))) {
      return
    }
    const vaultEnabled = Boolean(
      state.definition?.vaultSchema || state.definition?.intake?.vaultMount?.enabled,
    )
    const now = Date.now()
    const skipPersonal =
      !includePersonalSpace ||
      Boolean(
        state.__personalSpaceHydrating ||
          (Number(state.__personalSpaceHydratedAt || 0) > 0 &&
            now - Number(state.__personalSpaceHydratedAt) < 10_000),
      )

    state.__projectsHydrating = true
    if (!skipPersonal) state.__personalSpaceHydrating = true
    try {
      const [creditsRes, billingRes, projectsRes, vaultRes, spacesRes, opProjectsRes, personalRes] =
        await Promise.all([
          billingEnabled ? api.getCredits().catch(() => null) : Promise.resolve(null),
          billingEnabled ? api.getBillingSummary().catch(() => null) : Promise.resolve(null),
          api.listProjects().catch(() => ({ projects: [] })),
          vaultEnabled ? api.listVaultProfiles().catch(() => ({ profiles: [] })) : Promise.resolve({ profiles: [] }),
          state.definition?.spacePolicy?.sharedSpaceEnabled !== false
            ? api.getSharedSpaces().catch(() => ({ studioFiles: [], customerFiles: [] }))
            : Promise.resolve({ studioFiles: [], customerFiles: [] }),
          state.me?.isExplicitOperator
            ? api.listOperatorProjects(150).catch(() => ({ projects: [] }))
            : Promise.resolve({ projects: [] }),
          skipPersonal ? Promise.resolve(null) : api.listPersonalSpaceFiles().catch(() => null),
        ])
      state.credits = creditsRes
      state.billing = billingRes
      syncProjectListAndFreshness(projectsRes)
      state.__projectsHydratedAt = Date.now()
      state.operatorProjects = Array.isArray(opProjectsRes?.projects) ? opProjectsRes.projects : []
      state.vaultProfiles = vaultRes.profiles || []
      state.sharedSpaces = {
        studioFiles: Array.isArray(spacesRes?.studioFiles) ? spacesRes.studioFiles : [],
        customerFiles: Array.isArray(spacesRes?.customerFiles) ? spacesRes.customerFiles : [],
      }
      if (personalRes && Array.isArray(personalRes.files)) {
        state.personalSpaceFiles = personalRes.files
        state.personalSpaceGroups = Array.isArray(personalRes.groups) ? personalRes.groups : []
        state.personalSpaceLooseFiles = Array.isArray(personalRes.looseFiles) ? personalRes.looseFiles : []
        state.personalSpaceTotalBytes = Math.max(0, Number(personalRes.totalBytes || 0) || 0)
        state.__personalSpaceHydratedAt = Date.now()
      }
      ctx.workspaceCanvas?.setSharedSpaces(state.sharedSpaces)
      if (!state.selectedVaultProfileId && state.vaultProfiles.length > 0) {
        state.selectedVaultProfileId = state.vaultProfiles[0].id
      }
      if (includeVaultItems && state.selectedVaultProfileId) {
        await ensureVaultItemsLoaded({ force: true })
      }

      ctx.renderTopbarAccountPill()
      ctx.renderStorefrontNavCta()
      refreshAccountAndProjectDrawers()
      ctx.renderCanvasProjectTabs?.()
      ctx.updateOpenCanvasButton()
      ctx.updateComposerLockAndDisabled()
      ctx.v5Integration?.sync?.()

      // Feed hydrated billing directly into v5-extras (zero duplicate /billing/summary!) + refresh comms unread
      void ctx.v5Extras?.hydrateFromSession?.({
        billing: state.billing,
        entitlements: state.me?.entitlements ? { entitlements: state.me.entitlements } : null,
        authenticated: Boolean(state.me?.authenticated),
        fetchPlans: false,
      })
    } finally {
      state.__projectsHydrating = false
      if (!skipPersonal) state.__personalSpaceHydrating = false
    }
  }

  async function refreshSessionData(opts = {}) {
    state.me = opts?.preloadedMe || (await api.getMe())
    const isOperatorShared = state.definition?.spacePolicy?.workspaceAccess === 'operator_shared'
    if (!state.me.authenticated || (isOperatorShared && (state.me.isGuest || !state.me.isOperator))) {
      state.credits = null
      state.billing = null
      state.orgUsage = null
      state.selectedOrgId = null
      state.projects = []
      state.operatorProjects = []
      state.vaultProfiles = []
      state.vaultItems = []
      state.__vaultItemsProfileId = ''
      state.sharedSpaces = { studioFiles: [], customerFiles: [] }
      ctx.workspaceCanvas?.setSharedSpaces(state.sharedSpaces)
      ctx.renderTopbarAccountPill()
      ctx.renderStorefrontNavCta()
      refreshAccountAndProjectDrawers()
      ctx.updateComposerLockAndDisabled()
      return
    }

    if (opts?.deferSecondary === true) {
      ctx.renderTopbarAccountPill()
      ctx.updateComposerLockAndDisabled()
      void hydrateSecondarySessionData({
        includeVaultItems: false,
        includePersonalSpace: opts?.includePersonalSpace !== false,
      })
      return
    }

    await hydrateSecondarySessionData({
      includeVaultItems: Boolean(opts?.includeVaultItems),
      includePersonalSpace: Boolean(opts?.includePersonalSpace),
    })
  }

  async function ensureGuestAuthenticated() {
    const isOperatorShared = state.definition?.spacePolicy?.workspaceAccess === 'operator_shared'
    if (isOperatorShared) {
      if (state.me?.authenticated && !state.me?.isGuest) return state.me
      if (state.me?.authMode === 'oidc') {
        ctx.enterWorkroomLayer()
        ctx.setViewMode('oidc-gate')
        throw new Error('请先登录')
      }
      ctx.openOperatorAuthModal()
      throw new Error('请先登录操作员')
    }
    if (state.me?.authenticated) return state.me
    if (state.me?.authMode === 'oidc') {
      if (typeof ctx.openIdentityDialog === 'function') ctx.openIdentityDialog('login')
      else { ctx.enterWorkroomLayer(); ctx.setViewMode('oidc-gate') }
      throw new Error('请先登录')
    }
    await api.ensureGuestSession()
    await refreshSessionData()
    return state.me
  }

  async function refreshCreditsAndSync() {
    if (!state.me?.authenticated || !isBillingEnabled(state.definition)) return
    const [creditsRes, billingRes] = await Promise.all([
      api.getCredits(),
      api.getBillingSummary().catch(() => null),
    ])
    state.credits = creditsRes
    state.billing = billingRes
    const orgs = (billingRes?.accounts || []).filter((a) => a.type === 'organization')
    if (orgs.length > 0) {
      if (!state.selectedOrgId || !orgs.some((o) => o.id === state.selectedOrgId)) {
        state.selectedOrgId =
          billingRes?.activeAccount?.type === 'organization'
            ? billingRes.activeAccount.id
            : orgs[0].id
      }
      if (state.billingModalTab === 'team' || !el('credits-modal')?.classList.contains('hidden')) {
        try {
          state.orgUsage = await api.getOrganizationUsage(state.selectedOrgId)
        } catch {
          state.orgUsage = null
        }
      }
    } else {
      state.selectedOrgId = null
      state.orgUsage = null
    }
    ctx.renderTopbarAccountPill()
    refreshAccountAndProjectDrawers()
    ctx.renderQuotaSurfaces()
    ctx.updateComposerLockAndDisabled()
    ctx.syncTeamBoardKit?.()
    if (!el('credits-modal')?.classList.contains('hidden')) {
      renderCreditsModal()
    }
  }

  async function refreshProjectsOnly() {
    if (!state.me?.authenticated) return
    const res = await api.listProjects()
    syncProjectListAndFreshness(res)
    state.__projectsHydratedAt = Date.now()
    ctx.renderStorefrontNavCta()
    refreshAccountAndProjectDrawers()
    ctx.renderCanvasProjectTabs?.()
  }

  // Always land at the top of the modal body so the Payer Bar, Monthly Pass Hero and
  // Org Pool Summary are never clipped above the fold after a tab switch or re-open.
  function resetCreditsModalScroll() {
    const body = el('credits-modal-body')
    const card = el('credits-modal')?.querySelector('.studio-modal-card')
    if (body) body.scrollTop = 0
    if (card) card.scrollTop = 0
  }

  function renderCreditsModal() {
    renderUnifiedBillingModal({
      tabsEl: el('credits-modal-tabs'),
      bodyEl: el('credits-modal-body'),
      activeTab: state.billingModalTab,
      billing: state.billing,
      credits: state.credits,
      definition: state.definition,
      selectedOrgId: state.selectedOrgId,
      orgUsage: state.orgUsage,
      highlightPlanId: state.billingHighlightPlanId,
      unlockContext: state.billingUnlockContext,
      onSelectTab: async (nextTab) => {
        const tabChanged = state.billingModalTab !== nextTab
        state.billingModalTab = nextTab
        renderCreditsModal()
        resetCreditsModalScroll()
        if (nextTab === 'team' && state.selectedOrgId) {
          try {
            state.orgUsage = await api.getOrganizationUsage(state.selectedOrgId)
            renderCreditsModal()
            if (tabChanged) resetCreditsModalScroll()
          } catch {
            // ignore
          }
        }
      },
      onSwitchContext: async (billingAccountId) => {
        try {
          await api.switchBillingContext(billingAccountId)
          await refreshCreditsAndSync()
          ctx.showToast('已切换当前付费账户')
        } catch (err) {
          ctx.showToast(err.message || '切换账户失败', 'warn')
        }
      },
      onSubscribePlan: async ({ planId, billingAccountId, simulated }) => {
        try {
          const res = await api.subscribeMonthlyPlan({ planId, billingAccountId, simulated })
          await refreshCreditsAndSync()
          await ctx.refreshActiveProjectMeta({ syncEvents: true })
          const unblockedCount = Array.isArray(res.unblockedProjects)
            ? res.unblockedProjects.filter((u) => u.unblocked).length
            : 0
          ctx.showToast(
            unblockedCount > 0
              ? `月卡已开通生效，并已自动恢复 ${unblockedCount} 个暂停项目`
              : '月卡已开通生效，算力池优先抵扣且免单次基础费',
          )
        } catch (err) {
          ctx.showToast(err.message || '开通月卡失败', 'warn')
        }
      },
      onQuickTopUp: async ({ amountCredits, billingAccountId, isOrg }) => {
        try {
          if (isOrg && billingAccountId) {
            await api.topUpOrganization(billingAccountId, { amountCredits, simulated: true })
          } else {
            await api.simulatedWalletTopUp({ amountCredits, billingAccountId })
          }
          await refreshCreditsAndSync()
          await ctx.refreshActiveProjectMeta({ syncEvents: true })
          ctx.showToast(`充值成功（+${formatYuanShort(amountCredits)}）`)
        } catch (err) {
          ctx.showToast(err.message || '充值失败', 'warn')
        }
      },
      onEpayTopUp: async ({ amountYuan, paymentType }) => {
        const res = await api.createTopUpOrder({ amountYuan, paymentType })
        if (!api.isSafeRedirectUrl(res.checkoutUrl)) {
          throw new Error('支付跳转地址无效')
        }
        window.location.assign(res.checkoutUrl)
      },
      onCreateOrg: async ({ name, switchContext }) => {
        const res = await api.createBillingOrganization({ name, switchContext })
        state.selectedOrgId = res.organization.id
        await refreshCreditsAndSync()
        state.orgUsage = await api.getOrganizationUsage(res.organization.id).catch(() => null)
        renderCreditsModal()
        ctx.showToast(`已创建企业账户「${res.organization.name}」`)
      },
      onSelectOrg: async (orgId) => {
        state.selectedOrgId = orgId
        state.orgUsage = await api.getOrganizationUsage(orgId).catch(() => null)
        renderCreditsModal()
      },
      onAddMember: async (orgId, payload) => {
        await api.addOrganizationMember(orgId, payload)
        await refreshCreditsAndSync()
        state.orgUsage = await api.getOrganizationUsage(orgId).catch(() => null)
        renderCreditsModal()
        ctx.showToast(`已添加团队成员 ${payload.displayName || payload.subject}`)
      },
      onUpdateMemberLimit: async (orgId, memberSubject, monthlyTokenLimit) => {
        try {
          const res = await api.updateOrganizationMember(orgId, memberSubject, { monthlyTokenLimit })
          state.orgUsage = await api.getOrganizationUsage(orgId).catch(() => null)
          await ctx.refreshActiveProjectMeta({ syncEvents: true })
          renderCreditsModal()
          const restored = Array.isArray(res.unblockedProjects) ? res.unblockedProjects.length : 0
          ctx.showToast(
            monthlyTokenLimit === null
              ? restored > 0
                ? `已切换为全员共用池，并自动恢复 ${restored} 个项目`
                : '已切换为全员共用池'
              : restored > 0
                ? `月度限额已更新，并自动恢复 ${restored} 个项目`
                : '成员月度限额已保存',
          )
        } catch (err) {
          ctx.showToast(err.message || '更新限额失败', 'warn')
        }
      },
      onTopUpOrg: async (orgId, amountCredits) => {
        try {
          await api.topUpOrganization(orgId, { amountCredits, simulated: true })
          await refreshCreditsAndSync()
          state.orgUsage = await api.getOrganizationUsage(orgId).catch(() => null)
          await ctx.refreshActiveProjectMeta({ syncEvents: true })
          renderCreditsModal()
          ctx.showToast(`企业充值成功（+${formatYuanShort(amountCredits)}）`)
        } catch (err) {
          ctx.showToast(err.message || '企业充值失败', 'warn')
        }
      },
    })
  }

  async function openCreditsModal(initialTab = 'wallet', opts = {}) {
    if (!isBillingEnabled(state.definition)) {
      return
    }
    const normalizedOpts = opts && typeof opts === 'object' ? opts : {}
    state.billingModalTab =
      initialTab === 'team' || initialTab === 'pricing' ? initialTab : 'wallet'
    state.billingHighlightPlanId = normalizedOpts.highlightPlanId ?? null
    state.billingUnlockContext = normalizedOpts.unlockContext ?? null
    el('credits-modal')?.classList.remove('hidden')
    resetCreditsModalScroll()
    if (!state.me?.authenticated && state.me?.authMode !== 'oidc') {
      try {
        await ensureGuestAuthenticated()
      } catch {
        // fall through
      }
    }
    renderCreditsModal()
    resetCreditsModalScroll()
    await refreshCreditsAndSync()
    renderCreditsModal()
    // Content height grows once live billing arrives; pin to top again after layout settles.
    resetCreditsModalScroll()
    requestAnimationFrame(resetCreditsModalScroll)
  }

  async function checkReturningTopupOrder() {
    if (!state.me?.authenticated) return
    const params = new URLSearchParams(window.location.search)
    const orderId = params.get('topupOrder')?.trim()
    if (!orderId) return

    ctx.enterWorkroomLayer()
    void openCreditsModal()
    const banner = el('topup-order-banner')
    if (banner) {
      banner.classList.remove('hidden', 'ok', 'error')
      banner.textContent = `正在确认支付结果（订单 ${orderId}）…`
    }

    for (let i = 0; i < 12; i += 1) {
      try {
        const res = await api.getTopUpOrder(orderId)
        const order = res.order || res
        if (order.status === 'paid') {
          if (banner) {
            banner.classList.add('ok')
            banner.textContent = '充值已成功到账！'
          }
          await refreshCreditsAndSync()
          renderCreditsModal()
          await ctx.refreshActiveProjectMeta({ syncEvents: true })
          params.delete('topupOrder')
          const nextUrl = `${window.location.pathname}${params.toString() ? `?${params.toString()}` : ''}`
          window.history.replaceState({}, '', nextUrl)

          // Check if returning from an approval_gate checkout
          try {
            const rawPending = sessionStorage.getItem('ar_pending_card_approve')
            if (rawPending) {
              sessionStorage.removeItem('ar_pending_card_approve')
              const pending = JSON.parse(rawPending)
              if (pending?.projectId && pending?.cardId) {
                el('credits-modal')?.classList.add('hidden')
                await ctx.openProject(pending.projectId)
                await ctx.handleRespondCard(pending.cardId, { action: 'approve' })
                ctx.showBanner('✨ 支付成功并已确认下单，文件上传通道已解锁！', 'ok')
              }
            }
          } catch {
            // ignore
          }
          return
        }
        if (order.status === 'failed' || order.status === 'cancelled' || order.status === 'expired') {
          if (banner) {
            banner.classList.add('error')
            banner.textContent = `订单状态为 ${order.status}，未入账。`
          }
          return
        }
      } catch (err) {
        if (banner) {
          banner.classList.add('error')
          banner.textContent = `查询订单失败：${err.message}`
        }
        return
      }
      await new Promise((r) => setTimeout(r, 2000))
    }
  }

  function bindAccountBillingListeners() {
    el('vault-profile-select')?.addEventListener('change', async (e) => {
      state.selectedVaultProfileId = e.target.value
      await ensureVaultItemsLoaded({ force: true })
    })

    el('vault-create-profile-form')?.addEventListener('submit', async (e) => {
      e.preventDefault()
      const input = el('vault-new-profile-name')
      const name = input?.value.trim()
      if (!name) return
      await ensureGuestAuthenticated()
      const profileType = state.definition?.vaultSchema?.profileType || 'default'
      const res = await api.createVaultProfile({ name, profileType })
      if (input) input.value = ''
      state.selectedVaultProfileId = res.profile.id
      await refreshSessionData()
    })

    el('vault-create-item-form')?.addEventListener('submit', async (e) => {
      e.preventDefault()
      const errEl = el('vault-error')
      errEl?.classList.add('hidden')
      try {
        const hasCats = (state.definition?.vaultSchema?.categories || []).length > 0
        const category = hasCats
          ? el('vault-item-category')?.value
          : el('vault-item-category-text')?.value.trim() || 'general'
        const title = el('vault-item-title')?.value.trim()
        const summary = el('vault-item-summary')?.value.trim()
        const content = JSON.parse(el('vault-item-content')?.value.trim() || '{}')
        await api.createVaultItem({
          profileId: state.selectedVaultProfileId || undefined,
          category,
          title,
          summary,
          content,
        })
        if (el('vault-item-title')) el('vault-item-title').value = ''
        if (el('vault-item-summary')) el('vault-item-summary').value = ''
        if (el('vault-item-content')) el('vault-item-content').value = '{}'
        await refreshSessionData()
        ctx.showToast('已保存到企业资料库')
      } catch (err) {
        if (errEl) {
          errEl.textContent = err.message
          errEl.classList.remove('hidden')
        }
      }
    })

    el('btn-credits-close')?.addEventListener('click', () => {
      el('credits-modal')?.classList.add('hidden')
    })
    el('credits-modal')?.addEventListener('click', (e) => {
      if (e.target === el('credits-modal')) {
        el('credits-modal')?.classList.add('hidden')
      }
    })
  }

  return {
    refreshAccountAndProjectDrawers,
    ensureVaultItemsLoaded,
    hydrateSecondarySessionData,
    refreshSessionData,
    ensureGuestAuthenticated,
    refreshCreditsAndSync,
    refreshProjectsOnly,
    renderCreditsModal,
    openCreditsModal,
    checkReturningTopupOrder,
    bindAccountBillingListeners,
  }
}
