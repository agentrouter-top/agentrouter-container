// Pure 50px V5 Topbar (Plan A 4-Item Right Rail: 导出 / 交付终稿 / 铃铛 / 头像) +
// Whisper Cross-Project Notification Bell & 328px Popover + 4s Auto-Dismiss Toast +
// Slimmed 288px Porcelain Account Popover + Unified 4-Tab Settings Center delegation.
// Zero topbar rating/comms clutter, zero red counter badges, solid porcelain surface, safe DOM builders only.

import * as api from '../../modules/api.js'
import { resolveRecipeBranding } from '../../modules/oidc-link-helper.js'
import {
  getPreviewFiles,
  getPreviewProject,
  markCrossProjectNotificationRead,
  state,
} from '../../modules/state.js'
import { renderAccountPopoverInto } from './account-popover.js'
import { createChangelogModalController } from './changelog-modal.js'
import { createImContactsModalController } from './im-contacts-modal.js'
import { renderCrossToastInto, renderNotifyPopoverInto } from './notify-popover.js'
import { createSettingsCenterModalController } from './settings-center-modal.js'
import { createUpdatePillController } from './update-pill.js'
import { createWechatBindModalController, isWechatBindEligible } from './wechat-bind-modal.js'
import {
  clearEl,
  createBellSvg,
  createBrandMarkSvg,
  deriveUserMonogram,
  h,
  resolveDoc,
  resolveWin,
} from './dom-utils.js'

const CROSS_TOAST_DURATION_MS = 4000

export function createTopbarPopoversController({
  topbarMountEl = null,
  accountMountEl = null,
  notifyMountEl = null,
  toastHostEl = null,
  doc = null,
  win = null,
  fetchImpl = null,
  commerceKit = null,
  onReturnStorefront = null,
  onOpenVersions = null,
  onExportActiveRepo = null,
  onToggleDelivery = null,
  onSwitchPreviewProject = null,
  onOpenIdentityDialog = null,
  onOpenBillingModal = null,
  onOpenAccountDrawer = null,
  onSignOut = null,
  onShowToast = null,
  onReloadForUpdate = null,
  onOpenCommsModal = null,
} = {}) {
  let accountOpen = false, notifyOpen = false
  let activeToastRecord = null, toastDismissTimer = null, toastPaused = false
  let toastRemainingMs = CROSS_TOAST_DURATION_MS, toastStartedAt = 0
  let availableUpdateHash = null, dismissedUpdateHash = null
  let commsUnreadCount = Math.max(0, Number(state.platformCommsUnreadCount || 0) || 0)
  let commsUnreadSubject = commsUnreadCount > 0 ? String(state.me?.subject || '') : ''
  let hasExplicitCommsUnread = false, lastTopbarSig = '', lastUpdateSig = ''
  let wechatEndpoint = null, wechatEndpoints = [], wechatEndpointSubject = ''
  let imPendingInboundCount = 0, imContactsSubject = '', ownerAliasSummary = null

  const getDoc = () => resolveDoc(doc)
  const getWin = () => resolveWin(win)
  const getTopbarHost = () => topbarMountEl || getDoc()?.getElementById?.('v5-shell-topbar-mount') || null
  const getAccountHost = () => accountMountEl || getDoc()?.getElementById?.('v5-shell-account-popover-mount') || null
  const getNotifyHost = () => notifyMountEl || getDoc()?.getElementById?.('v5-shell-notify-popover-mount') || null
  const getToastHost = () =>
    toastHostEl || getDoc()?.getElementById?.('v5-shell-toast-host') || getDoc()?.getElementById?.('v5-canvas-toast-mount') || null

  function getEffectiveCommsUnread() {
    const curSubject = String(state.me?.subject || '')
    if (!state.me?.authenticated || !curSubject) {
      commsUnreadCount = 0; commsUnreadSubject = ''; hasExplicitCommsUnread = false
      return 0
    }
    if (hasExplicitCommsUnread) {
      if (!commsUnreadSubject || commsUnreadSubject !== curSubject) {
        commsUnreadCount = 0; commsUnreadSubject = ''; hasExplicitCommsUnread = false
        return 0
      }
      return commsUnreadCount
    }
    return Math.max(0, Number(state.platformCommsUnreadCount || 0) || 0)
  }

  function resolveScopedWechatState() {
    const curSubject = String(state.me?.subject || '')
    const match = Boolean(curSubject && wechatEndpointSubject && wechatEndpointSubject === curSubject)
    if (!isWechatBindEligible(state.me) || state.me?.wechatVaultConfigured === false || !match) {
      if (!match) { wechatEndpoint = null; wechatEndpoints = []; wechatEndpointSubject = '' }
      return { endpoint: null, list: [], badgeState: 'none' }
    }
    const list = Array.isArray(wechatEndpoints) && wechatEndpoints.length > 0
      ? wechatEndpoints : wechatEndpoint ? [wechatEndpoint] : []
    const badgeState = list.some((ep) => ep?.status === 'active')
      ? 'active'
      : list.some((ep) => ep?.status === 'reauth_required') ? 'reauth' : 'none'
    return { endpoint: wechatEndpoint, list, badgeState }
  }

  function resolveScopedImPending() {
    const curSubject = String(state.me?.subject || '')
    const match = Boolean(state.me?.authenticated && !state.me?.isGuest && curSubject && imContactsSubject && imContactsSubject === curSubject)
    if (!match) {
      if (!curSubject || (imContactsSubject && imContactsSubject !== curSubject)) {
        imPendingInboundCount = 0; imContactsSubject = ''; ownerAliasSummary = null
      }
      return 0
    }
    return imPendingInboundCount
  }

  function resolveAvatarDotTone() {
    // Bell owns cross-project notifications + platform comms unread; Avatar dot owns assistant/identity status ONLY.
    if (resolveScopedImPending() > 0) return 'indigo'
    const wx = resolveScopedWechatState()
    if (wx.badgeState === 'reauth') return 'amber'
    if (wx.badgeState === 'active') return 'emerald'
    return 'none'
  }

  function triggerOpenCommsModal(openOpts = {}) {
    closePopovers()
    if (typeof onOpenCommsModal === 'function') { onOpenCommsModal(openOpts); return }
    const w = getWin()
    if (w && typeof w.dispatchEvent === 'function') {
      const detail = { source: openOpts?.source || 'account_popover', ...(openOpts || {}) }
      const evt = typeof CustomEvent === 'function'
        ? new CustomEvent('xuzhang:open-comms-modal', { detail })
        : { type: 'xuzhang:open-comms-modal', detail }
      w.dispatchEvent(evt)
    }
  }

  const changelogModal = createChangelogModalController({
    doc, win, fetchImpl, onShowToast,
    getPendingUpdateHash: () => resolveEffectiveUpdateHash(),
    onReloadForUpdate: (info) => (typeof onReloadForUpdate === 'function' ? onReloadForUpdate(info) : getWin()?.location?.reload?.()),
  })

  let settingsCenter = null

  const wechatBindModal = createWechatBindModalController({
    doc, win, fetchImpl, onShowToast, onOpenIdentityDialog,
    onRequestHostClose: () => settingsCenter?.close?.(),
    onStatusChange: (nextEp, nextList = null) => {
      const curSubject = String(state.me?.subject || '')
      if (!curSubject || !isWechatBindEligible(state.me)) {
        wechatEndpoint = null; wechatEndpoints = []; wechatEndpointSubject = ''
      } else {
        wechatEndpoint = nextEp || null
        wechatEndpoints = Array.isArray(nextList) ? nextList : nextEp ? [nextEp] : []
        wechatEndpointSubject = nextEp ? curSubject : ''
      }
      renderTopbar()
      if (accountOpen) renderAccountPopover()
      settingsCenter?.syncBadges?.()
    },
  })

  const imContactsModal = createImContactsModalController({
    doc, win, fetchImpl, onShowToast, onOpenIdentityDialog,
    onRequestHostClose: () => settingsCenter?.close?.(),
    onPendingCountChange: (nextCount) => {
      const curSubject = String(state.me?.subject || '')
      if (!state.me?.authenticated || state.me?.isGuest || !curSubject) {
        imPendingInboundCount = 0; imContactsSubject = ''
      } else {
        imPendingInboundCount = Math.max(0, Number(nextCount) || 0)
        imContactsSubject = curSubject
      }
      renderTopbar()
      if (accountOpen) renderAccountPopover()
      settingsCenter?.syncBadges?.()
    },
    onStateChange: (detail) => {
      const curSubject = String(state.me?.subject || '')
      if (!state.me?.authenticated || state.me?.isGuest || !curSubject) {
        ownerAliasSummary = null; imContactsSubject = ''
      } else {
        ownerAliasSummary = detail?.ownerAlias || null
        imContactsSubject = curSubject
      }
      if (accountOpen) renderAccountPopover()
      settingsCenter?.syncBadges?.()
    },
  })

  function resetForSignOut() {
    settingsCenter?.close?.()
    wechatBindModal.resetSessionState?.()
    imContactsModal.resetSessionState?.()
    wechatEndpoint = null; wechatEndpoints = []; wechatEndpointSubject = ''
    imPendingInboundCount = 0; imContactsSubject = ''; ownerAliasSummary = null
    commsUnreadCount = 0; commsUnreadSubject = ''; hasExplicitCommsUnread = false
    state.platformCommsUnreadCount = 0
    closePopovers()
    renderTopbar({ force: true })
  }

  async function handleSignOutCleanup() {
    resetForSignOut()
    await onSignOut?.()
  }

  settingsCenter = createSettingsCenterModalController({
    doc, win, commerceKit, imContactsModal, wechatBindModal,
    getBadges: () => ({
      pendingInboundCount: resolveScopedImPending(),
      wechatState: resolveScopedWechatState().badgeState,
      commsUnreadCount: getEffectiveCommsUnread(),
    }),
    onOpenBillingModal,
    onOpenAccountDrawer,
    onOpenIdentityDialog,
    onOpenChangelogModal: (openOpts) => void openChangelogModal(openOpts),
    onOpenCommsModal: (openOpts) => triggerOpenCommsModal(openOpts),
    onSignOut: handleSignOutCleanup,
  })

  const openChangelogModal = (openOpts = {}) => { closePopovers(); return changelogModal.open(openOpts) }
  const openSettingsCenter = (openOpts = {}) => {
    closePopovers()
    const targetTab = String(openOpts?.tab || 'assistant').toLowerCase()
    if (targetTab !== 'wechat') maybeRefreshWechatStatus()
    if (targetTab !== 'assistant') maybeRefreshImContactsStatus()
    return settingsCenter.open(openOpts)
  }
  const openWechatBindModal = (openOpts = {}) => openSettingsCenter({ ...(openOpts || {}), tab: 'wechat' })
  const openImContactsModal = (openOpts = {}) => openSettingsCenter({ ...(openOpts || {}), tab: 'assistant' })

  function maybeRefreshImContactsStatus() {
    if (!state.me?.authenticated || state.me?.isGuest) {
      imPendingInboundCount = 0; imContactsSubject = ''; ownerAliasSummary = null
      return
    }
    if (typeof fetchImpl !== 'function' && typeof getWin()?.fetch !== 'function') return
    void imContactsModal.refreshPendingCount().catch(() => {})
  }

  function maybeRefreshWechatStatus() {
    if (!isWechatBindEligible(state.me) || state.me?.wechatVaultConfigured === false) {
      wechatEndpoint = null; wechatEndpoints = []; wechatEndpointSubject = ''
      void wechatBindModal.refreshStatus().catch(() => {})
      return
    }
    if (typeof fetchImpl !== 'function' && typeof getWin()?.fetch !== 'function') return
    void wechatBindModal.refreshStatus().catch(() => {})
  }

  const updatePill = createUpdatePillController({
    doc, win, fetchImpl, onReloadForUpdate,
    onOpenChangelogModal: (openOpts) => void openChangelogModal(openOpts),
    onDismiss: () => dismissUpdate(),
  })

  function isInActiveEngineeringRepo() {
    const previewProj = getPreviewProject()
    return state.activeSpace === 'repo' && Boolean(previewProj && previewProj.id)
  }

  function getUnreadNotificationCount() {
    const list = Array.isArray(state.crossProjectNotifications) ? state.crossProjectNotifications : []
    return list.filter((item) => item && !item.read).length
  }

  function closePopovers() {
    const changed = accountOpen || notifyOpen
    accountOpen = false; notifyOpen = false
    if (changed) { renderTopbar(); renderAccountPopover(); renderNotifyPopover() }
  }

  function handleGlobalKeydown(e) {
    if (e.key !== 'Escape' || e.defaultPrevented) return
    if (updatePill.isPreviewOpen()) {
      e.preventDefault?.(); e.stopPropagation?.(); e.stopImmediatePropagation?.()
      updatePill.closePreviewImmediate()
      return
    }
    if (accountOpen || notifyOpen) { e.preventDefault?.(); closePopovers() }
  }

  function handleGlobalClick(e) {
    if (!accountOpen && !notifyOpen) return
    const target = e.target
    if (getTopbarHost()?.contains?.(target) || getAccountHost()?.contains?.(target) || getNotifyHost()?.contains?.(target)) return
    closePopovers()
  }

  async function triggerDefaultExport() {
    if (typeof onExportActiveRepo === 'function') { await onExportActiveRepo(); return }
    const proj = getPreviewProject()
    if (!proj?.id) return
    const files = getPreviewFiles()
    const deliverable = files.find((f) => f?.area === 'deliverables') || files.find((f) => f && /\.(?:docx|pdf|md)$/i.test(String(f.filename || '')))
    if (deliverable?.id) {
      const url = /\.md$/i.test(String(deliverable.filename || ''))
        ? api.buildFileExportUrl(proj.id, deliverable.id, 'docx')
        : api.buildFileDownloadUrl(proj.id, deliverable.id)
      getWin()?.open?.(url, '_blank', 'noopener,noreferrer')
      onShowToast?.(`正在导出《${deliverable.filename}》`, 'ok', 2800)
    } else if (state.previewMasterDoc?.available) {
      try {
        const compiled = await api.compileProjectMasterDoc(proj.id)
        const blobUrl = URL.createObjectURL(compiled.blob)
        const d = getDoc()
        const a = h('a', { href: blobUrl, download: compiled.filename || 'deliverable.docx' }, [], d)
        d?.body?.appendChild?.(a); a?.click?.(); a?.remove?.()
        setTimeout(() => URL.revokeObjectURL(blobUrl), 2500)
      } catch (err) {
        onShowToast?.(err?.message || '导出失败，请重试', 'warn', 3600)
      }
    } else {
      onShowToast?.('当前工程暂无可导出成稿，请先生成交付文档', 'info', 2800)
    }
  }

  function resolveEffectiveUpdateHash() {
    const fromState = typeof state.availableUpdateBuildHash === 'string' && state.availableUpdateBuildHash.trim()
      ? state.availableUpdateBuildHash.trim() : null
    return availableUpdateHash || fromState
  }

  function renderUpdateSlot(fullSlotEl, microSlotEl) {
    const d = getDoc()
    const fullTarget = fullSlotEl || d?.getElementById?.('v5-topbar-update-slot')
    const microTarget = microSlotEl || d?.getElementById?.('v5-topbar-micro-slot')
    if (!d || (!fullTarget && !microTarget)) return
    const hash = resolveEffectiveUpdateHash()
    const minimized = Boolean(hash && hash === dismissedUpdateHash)
    lastUpdateSig = `${hash || ''}|${minimized ? 1 : 0}`
    updatePill.renderSlots({ fullSlotEl: fullTarget, microSlotEl: microTarget, hash: hash || null, minimized })
  }

  function showUpdateAvailable(detail = {}) {
    if (!detail || typeof detail !== 'object') return
    const latestHash =
      (typeof detail.latestBuildHash === 'string' && detail.latestBuildHash.trim()) ||
      (typeof detail.buildHash === 'string' && detail.buildHash.trim()) || ''
    if (!latestHash) return
    availableUpdateHash = latestHash
    renderUpdateSlot()
    if (changelogModal.isOpen()) changelogModal.syncPendingUpdate?.()
  }

  function dismissUpdate() {
    const hash = resolveEffectiveUpdateHash()
    if (hash) dismissedUpdateHash = hash
    renderUpdateSlot()
  }

  function setCommsUnreadCount(nextCount) {
    const normalized = Math.max(0, Number(nextCount) || 0)
    const curSubject = String(state.me?.subject || '')
    if (hasExplicitCommsUnread && normalized === commsUnreadCount && commsUnreadSubject === curSubject) return
    hasExplicitCommsUnread = true
    commsUnreadCount = normalized
    commsUnreadSubject = curSubject
    renderTopbar()
    if (accountOpen) renderAccountPopover()
    if (notifyOpen) renderNotifyPopover()
    settingsCenter?.syncBadges?.()
  }

  function renderTopbar({ force = false } = {}) {
    const d = getDoc()
    const host = getTopbarHost()
    if (!d || !host) return

    const inRepo = isInActiveEngineeringRepo()
    const proj = inRepo ? getPreviewProject() : null
    const repoTitle = proj?.title || '未命名工程'
    const repoVer = (state.activeReadme?.projectId === proj?.id && state.activeReadme?.version) || proj?.latestVersion || 'v0.1'
    const bellHasWhisper = getUnreadNotificationCount() > 0 || getEffectiveCommsUnread() > 0
    const avatarDotTone = resolveAvatarDotTone()
    const monogram = deriveUserMonogram(state.me)
    const displayName = state.me?.name || state.me?.username || (state.me?.isGuest ? '访客' : '未登录')
    const updateHash = resolveEffectiveUpdateHash() || ''
    const nextUpdateSig = `${updateHash}|${updateHash && updateHash === dismissedUpdateHash ? 1 : 0}`
    const nextTopbarSig = `${inRepo ? 1 : 0}|${proj?.id || ''}|${repoTitle}|${repoVer}|${state.activeLeftTab || ''}|${bellHasWhisper ? 1 : 0}|${avatarDotTone}|${monogram}|${displayName}|${accountOpen ? 1 : 0}|${notifyOpen ? 1 : 0}`
    if (!force && nextTopbarSig === lastTopbarSig && host.childNodes?.length > 0) {
      if (nextUpdateSig !== lastUpdateSig) renderUpdateSlot()
      return
    }
    lastTopbarSig = nextTopbarSig
    clearEl(host)

    const brandName = resolveRecipeBranding(state.definition).shortBrand || 'AgentRouter'
    const brandBtn = h('button', {
      id: 'v5-topbar-brand', type: 'button', class: 'v5-brand-btn', 'aria-label': `${brandName}首页`,
      on: { click: () => { closePopovers(); if (state.definition?.canvasPolicy?.storefrontEnabled !== false) onReturnStorefront?.() } },
    }, [createBrandMarkSvg('v5-brand-mark', d), h('span', { class: 'v5-brand-name', text: brandName }, [], d)], d)

    const contextChildren = [
      h('span', {
        id: 'v5-top-ctx-name', class: `v5-top-context-name${inRepo ? '' : ' is-quiet'}`,
        text: inRepo ? repoTitle : '个人工作台', title: inRepo ? repoTitle : '个人工作台',
      }, [], d),
    ]
    if (inRepo) {
      contextChildren.push(
        h('button', {
          id: 'v5-top-ctx-ver', type: 'button', class: `v5-top-ver-btn${state.activeLeftTab === 'versions' ? ' is-active' : ''}`,
          title: '查看版本记录与差异', text: repoVer,
          on: { click: () => { closePopovers(); onOpenVersions?.(proj.id) } },
        }, [], d),
      )
    }

    const leftSlot = h('div', { class: 'v5-top-left' }, [
      brandBtn, h('span', { class: 'v5-top-sep', 'aria-hidden': 'true' }, [], d), h('span', { class: 'v5-top-context' }, contextChildren, d),
    ], d)

    const rightChildren = []
    if (inRepo) {
      rightChildren.push(
        h('button', { id: 'v5-btn-export', type: 'button', class: 'v5-hairline-btn', text: '导出', on: { click: () => { closePopovers(); void triggerDefaultExport() } } }, [], d),
        h('button', {
          id: 'v5-btn-deliver', type: 'button', class: `v5-primary-pill${state.activeLeftTab === 'delivery' ? ' is-active-pill' : ''}`,
          text: '交付终稿', on: { click: () => { closePopovers(); onToggleDelivery?.(proj.id) } },
        }, [], d),
      )
    }

    const bellBtn = h('button', {
      id: 'v5-btn-notify-bell', type: 'button', class: `v5-notify-bell-btn${notifyOpen ? ' is-open' : ''}`,
      'aria-label': bellHasWhisper ? '跨项目后台动态与平台回复（有未读）' : '跨项目后台动态',
      'aria-expanded': String(notifyOpen),
      on: {
        click: (e) => {
          e.stopPropagation?.(); accountOpen = false; notifyOpen = !notifyOpen
          renderTopbar(); renderAccountPopover(); renderNotifyPopover()
        },
      },
    }, [
      createBellSvg(d),
      h('span', { id: 'v5-notify-dot', class: `v5-notify-dot${bellHasWhisper ? '' : ' is-hidden'}`, 'aria-hidden': 'true' }, [], d),
    ], d)

    const avatarChildren = [monogram]
    if (avatarDotTone !== 'none') {
      avatarChildren.push(h('span', { id: 'v5-avatar-status-dot', class: `v5-avatar-status-dot is-${avatarDotTone}`, 'aria-hidden': 'true' }, [], d))
    }

    const acctBtn = h('button', {
      id: 'v5-btn-account-monogram', type: 'button', class: `v5-user-monogram${accountOpen ? ' is-open' : ''}`,
      title: `${displayName} · 助手与设置`, 'aria-label': '打开个人账号与助手设置浮层', 'aria-expanded': String(accountOpen),
      on: {
        click: (e) => {
          e.stopPropagation?.(); notifyOpen = false; accountOpen = !accountOpen
          if (accountOpen) { maybeRefreshWechatStatus(); maybeRefreshImContactsStatus() }
          renderTopbar(); renderNotifyPopover(); renderAccountPopover()
        },
      },
    }, avatarChildren, d)

    const updateSlot = h('div', { id: 'v5-topbar-update-slot', class: 'v5-top-center', dataset: { updateState: 'hidden' } }, [], d)
    const microSlot = h('div', { id: 'v5-topbar-micro-slot', class: 'v5-topbar-micro-slot', dataset: { updateState: 'hidden' } }, [], d)
    rightChildren.unshift(microSlot)
    rightChildren.push(h('div', { class: 'v5-notify-anchor' }, [bellBtn], d), acctBtn)
    host.appendChild(h('header', { id: 'v5-topbar', class: 'v5-topbar', role: 'banner' }, [
      leftSlot, updateSlot, h('div', { class: 'v5-top-right' }, rightChildren, d),
    ], d))
    renderUpdateSlot(updateSlot, microSlot)
  }

  function renderNotifyPopover() {
    const host = getNotifyHost()
    if (!host) return
    if (!notifyOpen) { if (host.childNodes?.length > 0) clearEl(host); return }
    renderNotifyPopoverInto(host, {
      doc, commsUnreadCount: getEffectiveCommsUnread(), onClose: closePopovers,
      onRefresh: () => { renderTopbar(); renderNotifyPopover() },
      onSwitchPreviewProject,
      onOpenCommsModal: (openOpts) => triggerOpenCommsModal(openOpts),
    })
  }

  function renderAccountPopover() {
    const host = getAccountHost()
    if (!host) return
    if (!accountOpen) { if (host.childNodes?.length > 0) clearEl(host); return }
    const wx = resolveScopedWechatState()
    renderAccountPopoverInto(host, {
      doc, commerceKit, wechatEndpoint: wx.endpoint, wechatEndpoints: wx.list,
      imPendingInboundCount: resolveScopedImPending(), ownerAlias: ownerAliasSummary,
      commsUnreadCount: getEffectiveCommsUnread(),
      onClose: closePopovers, onOpenIdentityDialog, onOpenBillingModal,
      onOpenSettingsCenter: (openOpts) => void openSettingsCenter(openOpts),
      onOpenCommsModal: (openOpts) => triggerOpenCommsModal(openOpts),
      onOpenChangelogModal: (openOpts) => void openChangelogModal(openOpts),
      onSignOut: handleSignOutCleanup,
    })
  }

  function clearToastTimer() { if (toastDismissTimer) { clearTimeout(toastDismissTimer); toastDismissTimer = null } }
  function dismissCrossToast() { clearToastTimer(); activeToastRecord = null; const host = getToastHost(); if (host) clearEl(host) }
  function scheduleToastAutoDismiss(ms = CROSS_TOAST_DURATION_MS) {
    clearToastTimer(); toastRemainingMs = Math.max(200, ms); toastStartedAt = Date.now()
    toastDismissTimer = setTimeout(() => dismissCrossToast(), toastRemainingMs)
  }

  function renderCrossToast() {
    renderCrossToastInto(getToastHost(), activeToastRecord, {
      doc,
      onPause: (toastEl) => {
        if (toastPaused) return
        toastPaused = true; toastRemainingMs = Math.max(400, toastRemainingMs - (Date.now() - toastStartedAt))
        clearToastTimer(); toastEl.classList.add('is-paused')
      },
      onResume: (toastEl) => {
        if (!toastPaused || !activeToastRecord) return
        toastPaused = false; toastEl.classList.remove('is-paused'); scheduleToastAutoDismiss(toastRemainingMs)
      },
      onAction: (item) => {
        markCrossProjectNotificationRead(item.id); dismissCrossToast(); renderTopbar(); renderNotifyPopover()
        onSwitchPreviewProject?.(item.projectId, { tab: item.targetView || 'brief', fileId: item.targetFileId || null })
      },
      onDismiss: dismissCrossToast,
    })
  }

  function showCrossProjectToast(record) {
    if (!record?.projectId) return
    activeToastRecord = record; toastPaused = false
    renderTopbar(); renderNotifyPopover(); renderCrossToast()
    scheduleToastAutoDismiss(CROSS_TOAST_DURATION_MS)
  }

  const winHandlers = [
    ['xuzhang:cross-project-notify', (e) => { if (e?.detail?.projectId) showCrossProjectToast(e.detail) }],
    ['xuzhang:app-update-available', (e) => showUpdateAvailable(e?.detail || {})],
    ['xuzhang:open-changelog-modal', (e) => void openChangelogModal(e?.detail || {})],
    ['xuzhang:open-wechat-bind', (e) => void openWechatBindModal(e?.detail || {})],
    ['xuzhang:open-wechat-bind-modal', (e) => void openWechatBindModal(e?.detail || {})],
    ['xuzhang:open-im-contacts', (e) => void openImContactsModal(e?.detail || {})],
    ['xuzhang:open-im-contacts-modal', (e) => void openImContactsModal(e?.detail || {})],
    ['xuzhang:open-settings-center', (e) => void openSettingsCenter(e?.detail || {})],
    ['xuzhang:comms-unread-change', (e) => { if (typeof e?.detail?.unreadTotal === 'number') setCommsUnreadCount(e.detail.unreadTotal) }],
  ]

  function bind() {
    getDoc()?.addEventListener?.('keydown', handleGlobalKeydown)
    getDoc()?.addEventListener?.('click', handleGlobalClick)
    const w = getWin()
    for (const [evtName, fn] of winHandlers) w?.addEventListener?.(evtName, fn)
  }

  function unbind() {
    getDoc()?.removeEventListener?.('keydown', handleGlobalKeydown)
    getDoc()?.removeEventListener?.('click', handleGlobalClick)
    const w = getWin()
    for (const [evtName, fn] of winHandlers) w?.removeEventListener?.(evtName, fn)
    clearToastTimer()
  }

  function sync() { renderTopbar(); renderAccountPopover(); renderNotifyPopover(); settingsCenter?.syncBadges?.() }

  return {
    bind, unbind, sync,
    openAccountPopover: () => { notifyOpen = false; accountOpen = true; maybeRefreshWechatStatus(); maybeRefreshImContactsStatus(); sync() },
    openNotifyPopover: () => { accountOpen = false; notifyOpen = true; sync() },
    closePopovers, showCrossProjectToast, dismissCrossToast, showUpdateAvailable, dismissUpdate, setCommsUnreadCount, resetForSignOut,
    getCommsUnreadCount: () => getEffectiveCommsUnread(),
    getUpdateState: () => {
      const hash = resolveEffectiveUpdateHash()
      return {
        visible: Boolean(hash && hash !== dismissedUpdateHash),
        minimized: Boolean(hash && hash === dismissedUpdateHash),
        hasPendingUpdate: Boolean(hash), mode: updatePill.getMode(), previewOpen: updatePill.isPreviewOpen(),
        latestBuildHash: hash, dismissedBuildHash: dismissedUpdateHash,
      }
    },
    updatePill, openChangelogModal, closeChangelogModal: () => changelogModal.close(), changelogModal,
    openSettingsCenter, closeSettingsCenter: () => settingsCenter.close(), settingsCenter,
    openWechatBindModal, closeWechatBindModal: () => { settingsCenter.close(); wechatBindModal.close() }, wechatBindModal,
    openImContactsModal, closeImContactsModal: () => { settingsCenter.close(); imContactsModal.close() }, imContactsModal,
    isAccountOpen: () => accountOpen, isNotifyOpen: () => notifyOpen,
    destroy: () => {
      unbind(); updatePill.destroy(); changelogModal.destroy(); settingsCenter.destroy()
      wechatBindModal.destroy(); imContactsModal.destroy(); closePopovers(); dismissCrossToast()
    },
  }
}
