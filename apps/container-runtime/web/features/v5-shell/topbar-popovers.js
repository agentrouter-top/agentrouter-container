// Pure 50px V5 Topbar + Whisper Cross-Project Notification Bell & 328px Popover +
// Bottom-Left 4s Auto-Dismiss Porcelain Toast + Minimal 288px Account Popover delegation.
// Zero topbar rating button, zero red numeric counter badges, pure porcelain surface, safe DOM builders only.

import * as api from '../../modules/api.js'
import {
  getPreviewFiles,
  getPreviewProject,
  markAllCrossProjectNotificationsRead,
  markCrossProjectNotificationRead,
  state,
} from '../../modules/state.js'
import { renderAccountPopoverInto } from './account-popover.js'
import { createChangelogModalController } from './changelog-modal.js'
import { createUpdatePillController } from './update-pill.js'
import { createWechatBindModalController, isWechatBindEligible } from './wechat-bind-modal.js'
import {
  clearEl,
  createBellSvg,
  createBrandMarkSvg,
  deriveUserMonogram,
  formatRelativeTimeZh,
  h,
  resolveDoc,
  resolveWin,
  svgEl,
} from './dom-utils.js'

function createCommsEntrySvg(docOverride = null) {
  return svgEl(
    'svg',
    {
      viewBox: '0 0 16 16',
      fill: 'none',
      stroke: 'currentColor',
      'stroke-width': '1.45',
      'stroke-linecap': 'round',
      'stroke-linejoin': 'round',
      'aria-hidden': 'true',
    },
    [
      svgEl('rect', { x: '2.2', y: '2.4', width: '11.6', height: '11.2', rx: '2' }, [], docOverride),
      svgEl('path', { d: 'M5.2 6h5.6M5.2 9h3.8' }, [], docOverride),
    ],
    docOverride,
  )
}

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
  let accountOpen = false
  let notifyOpen = false
  let activeToastRecord = null
  let toastDismissTimer = null
  let toastPaused = false
  let toastRemainingMs = CROSS_TOAST_DURATION_MS
  let toastStartedAt = 0
  let availableUpdateHash = null
  let dismissedUpdateHash = null
  let commsUnreadCount = Math.max(0, Number(state.platformCommsUnreadCount || 0) || 0)
  let hasExplicitCommsUnread = false
  let lastTopbarSig = ''
  let lastUpdateSig = ''
  let wechatEndpoint = null
  let wechatEndpoints = []
  let wechatEndpointSubject = ''

  const changelogModal = createChangelogModalController({
    doc,
    win,
    fetchImpl,
    onShowToast,
    getPendingUpdateHash: () => resolveEffectiveUpdateHash(),
    onReloadForUpdate: (info) => {
      if (typeof onReloadForUpdate === 'function') {
        onReloadForUpdate(info)
      } else {
        getWin()?.location?.reload?.()
      }
    },
  })

  const wechatBindModal = createWechatBindModalController({
    doc,
    win,
    fetchImpl,
    onShowToast,
    onOpenIdentityDialog,
    onStatusChange: (nextEp, nextList = null) => {
      wechatEndpoint = nextEp || null
      wechatEndpoints = Array.isArray(nextList) ? nextList : nextEp ? [nextEp] : []
      wechatEndpointSubject = nextEp ? String(state.me?.subject || '') : ''
      if (accountOpen) renderAccountPopover()
    },
  })

  function openChangelogModal(openOpts = {}) {
    closePopovers()
    return changelogModal.open(openOpts)
  }

  function openWechatBindModal(openOpts = {}) {
    closePopovers()
    return wechatBindModal.open(openOpts)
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
    doc,
    win,
    fetchImpl,
    onReloadForUpdate,
    onOpenChangelogModal: (openOpts) => void openChangelogModal(openOpts),
    onDismiss: () => dismissUpdate(),
  })

  const getDoc = () => resolveDoc(doc)
  const getWin = () => resolveWin(win)
  const getTopbarHost = () => topbarMountEl || getDoc()?.getElementById?.('v5-shell-topbar-mount') || null
  const getAccountHost = () => accountMountEl || getDoc()?.getElementById?.('v5-shell-account-popover-mount') || null
  const getNotifyHost = () => notifyMountEl || getDoc()?.getElementById?.('v5-shell-notify-popover-mount') || null
  const getToastHost = () =>
    toastHostEl ||
    getDoc()?.getElementById?.('v5-shell-toast-host') ||
    getDoc()?.getElementById?.('v5-canvas-toast-mount') ||
    null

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
    accountOpen = false
    notifyOpen = false
    if (changed) {
      renderTopbar()
      renderAccountPopover()
      renderNotifyPopover()
    }
  }

  function handleGlobalKeydown(e) {
    if (e.key !== 'Escape' || e.defaultPrevented) return
    if (updatePill.isPreviewOpen()) {
      e.preventDefault?.()
      e.stopPropagation?.()
      e.stopImmediatePropagation?.()
      updatePill.closePreviewImmediate()
      return
    }
    if (accountOpen || notifyOpen) {
      e.preventDefault?.()
      closePopovers()
    }
  }

  function handleGlobalClick(e) {
    if (!accountOpen && !notifyOpen) return
    const target = e.target
    if (
      getTopbarHost()?.contains?.(target) ||
      getAccountHost()?.contains?.(target) ||
      getNotifyHost()?.contains?.(target)
    ) {
      return
    }
    closePopovers()
  }

  async function triggerDefaultExport() {
    if (typeof onExportActiveRepo === 'function') {
      await onExportActiveRepo()
      return
    }
    const proj = getPreviewProject()
    if (!proj?.id) return
    const files = getPreviewFiles()
    const deliverable =
      files.find((f) => f && f.area === 'deliverables') ||
      files.find((f) => f && /\.(?:docx|pdf|md)$/i.test(String(f.filename || '')))
    const w = getWin()
    if (deliverable?.id) {
      const url = /\.md$/i.test(String(deliverable.filename || ''))
        ? api.buildFileExportUrl(proj.id, deliverable.id, 'docx')
        : api.buildFileDownloadUrl(proj.id, deliverable.id)
      w?.open?.(url, '_blank', 'noopener,noreferrer')
      onShowToast?.(`正在导出《${deliverable.filename}》`, 'ok', 2800)
    } else if (state.previewMasterDoc?.available) {
      try {
        const compiled = await api.compileProjectMasterDoc(proj.id)
        const blobUrl = URL.createObjectURL(compiled.blob)
        const d = getDoc()
        const a = h('a', { href: blobUrl, download: compiled.filename || 'deliverable.docx' }, [], d)
        d?.body?.appendChild?.(a)
        a?.click?.()
        a?.remove?.()
        setTimeout(() => URL.revokeObjectURL(blobUrl), 2500)
      } catch (err) {
        onShowToast?.(err?.message || '导出失败，请重试', 'warn', 3600)
      }
    } else {
      onShowToast?.('当前工程暂无可导出成稿，请先生成交付文档', 'info', 2800)
    }
  }

  function resolveEffectiveUpdateHash() {
    const fromState =
      typeof state.availableUpdateBuildHash === 'string' && state.availableUpdateBuildHash.trim()
        ? state.availableUpdateBuildHash.trim()
        : null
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
    updatePill.renderSlots({
      fullSlotEl: fullTarget,
      microSlotEl: microTarget,
      hash: hash || null,
      minimized,
    })
  }

  function showUpdateAvailable(detail = {}) {
    if (!detail || typeof detail !== 'object') return
    const latestHash =
      typeof detail.latestBuildHash === 'string' && detail.latestBuildHash.trim()
        ? detail.latestBuildHash.trim()
        : typeof detail.buildHash === 'string' && detail.buildHash.trim()
          ? detail.buildHash.trim()
          : ''
    if (!latestHash) return
    availableUpdateHash = latestHash
    renderUpdateSlot()
    if (changelogModal.isOpen()) changelogModal.syncPendingUpdate?.()
  }

  function dismissUpdate() {
    const hash = resolveEffectiveUpdateHash()
    if (hash) {
      dismissedUpdateHash = hash
    }
    renderUpdateSlot()
  }

  function handleAppUpdateEvent(evt) {
    showUpdateAvailable(evt?.detail || {})
  }

  function setCommsUnreadCount(nextCount) {
    const normalized = Math.max(0, Number(nextCount) || 0)
    if (hasExplicitCommsUnread && normalized === commsUnreadCount) return
    hasExplicitCommsUnread = true
    commsUnreadCount = normalized
    renderTopbar()
  }

  function handleOpenChangelogEvent(evt) {
    void openChangelogModal(evt?.detail || {})
  }

  function handleOpenWechatBindEvent(evt) {
    void openWechatBindModal(evt?.detail || {})
  }

  function handleCommsUnreadEvent(evt) {
    if (evt?.detail && typeof evt.detail.unreadTotal === 'number') {
      setCommsUnreadCount(evt.detail.unreadTotal)
    }
  }

  function renderTopbar({ force = false } = {}) {
    const d = getDoc()
    const host = getTopbarHost()
    if (!d || !host) return

    const inRepo = isInActiveEngineeringRepo()
    const proj = inRepo ? getPreviewProject() : null
    const repoTitle = proj?.title || '未命名工程'
    const repoVer =
      (state.activeReadme?.projectId === proj?.id && state.activeReadme?.version) ||
      proj?.latestVersion ||
      'v0.1'
    const unreadCount = getUnreadNotificationCount()
    const effectiveCommsUnread = hasExplicitCommsUnread
      ? commsUnreadCount
      : Math.max(0, Number(state.platformCommsUnreadCount || 0) || 0)
    const monogram = deriveUserMonogram(state.me)
    const displayName = state.me?.name || state.me?.username || (state.me?.isGuest ? '访客' : '未登录')
    const updateHash = resolveEffectiveUpdateHash() || ''
    const nextUpdateSig = `${updateHash}|${updateHash && updateHash === dismissedUpdateHash ? 1 : 0}`
    const nextTopbarSig = `${inRepo ? 1 : 0}|${proj?.id || ''}|${repoTitle}|${repoVer}|${state.activeLeftTab || ''}|${unreadCount > 0 ? 1 : 0}|${effectiveCommsUnread}|${monogram}|${displayName}|${accountOpen ? 1 : 0}|${notifyOpen ? 1 : 0}`
    if (!force && nextTopbarSig === lastTopbarSig && host.childNodes?.length > 0) {
      if (nextUpdateSig !== lastUpdateSig) renderUpdateSlot()
      return
    }
    lastTopbarSig = nextTopbarSig
    clearEl(host)

    const brandBtn = h('button', {
      id: 'v5-topbar-brand',
      type: 'button',
      class: 'v5-brand-btn',
      'aria-label': '序章首页',
      on: {
        click: () => {
          closePopovers()
          if (state.definition?.canvasPolicy?.storefrontEnabled !== false) onReturnStorefront?.()
        },
      },
    }, [createBrandMarkSvg('v5-brand-mark', d), h('span', { class: 'v5-brand-name', text: '序章' }, [], d)], d)

    const contextChildren = [
      h('span', {
        id: 'v5-top-ctx-name',
        class: `v5-top-context-name${inRepo ? '' : ' is-quiet'}`,
        text: inRepo ? repoTitle : '个人工作台',
        title: inRepo ? repoTitle : '个人工作台',
      }, [], d),
    ]
    if (inRepo) {
      contextChildren.push(
        h('button', {
          id: 'v5-top-ctx-ver',
          type: 'button',
          class: `v5-top-ver-btn${state.activeLeftTab === 'versions' ? ' is-active' : ''}`,
          title: '查看版本记录与差异',
          text: repoVer,
          on: { click: () => { closePopovers(); onOpenVersions?.(proj.id) } },
        }, [], d),
      )
    }

    const leftSlot = h('div', { class: 'v5-top-left' }, [
      brandBtn,
      h('span', { class: 'v5-top-sep', 'aria-hidden': 'true' }, [], d),
      h('span', { class: 'v5-top-context' }, contextChildren, d),
    ], d)

    const rightChildren = []
    // Show `导出` / `交付终稿` STRICTLY ONLY inside an active Engineering Repo; ZERO topbar rating button!
    if (inRepo) {
      rightChildren.push(
        h('button', {
          id: 'v5-btn-export',
          type: 'button',
          class: 'v5-hairline-btn',
          text: '导出',
          on: { click: () => { closePopovers(); void triggerDefaultExport() } },
        }, [], d),
        h('button', {
          id: 'v5-btn-deliver',
          type: 'button',
          class: `v5-primary-pill${state.activeLeftTab === 'delivery' ? ' is-active-pill' : ''}`,
          text: '交付终稿',
          on: { click: () => { closePopovers(); onToggleDelivery?.(proj.id) } },
        }, [], d),
      )
    }

    const commsBtn = h('button', {
      id: 'v5-btn-platform-comms',
      type: 'button',
      class: `v5-top-comms-btn${effectiveCommsUnread > 0 ? ' has-unread' : ''}`,
      title: '联络单 / 平台反馈',
      'aria-label': effectiveCommsUnread > 0 ? `平台联络与反馈（${effectiveCommsUnread} 条未读）` : '平台联络与反馈',
      on: {
        click: (e) => {
          e?.stopPropagation?.()
          closePopovers()
          if (typeof onOpenCommsModal === 'function') {
            onOpenCommsModal()
          } else {
            const w = getWin()
            if (w && typeof w.dispatchEvent === 'function') {
              const evt =
                typeof CustomEvent === 'function'
                  ? new CustomEvent('xuzhang:open-comms-modal', { detail: { source: 'topbar' } })
                  : { type: 'xuzhang:open-comms-modal', detail: { source: 'topbar' } }
              w.dispatchEvent(evt)
            }
          }
        },
      },
    }, [
      createCommsEntrySvg(d),
      h('span', { text: '平台联络' }, [], d),
      h('span', {
        id: 'v5-comms-unread-dot',
        class: `v5-comms-unread-dot${effectiveCommsUnread > 0 ? '' : ' is-hidden'}`,
        'aria-hidden': 'true',
      }, [], d),
      h('span', {
        id: 'v5-comms-unread-count',
        class: `v5x-mono v5-comms-unread-count${effectiveCommsUnread > 0 ? '' : ' is-hidden'}`,
        text: effectiveCommsUnread > 99 ? '99+' : effectiveCommsUnread > 0 ? String(effectiveCommsUnread) : '',
      }, [], d),
    ], d)

    const bellBtn = h('button', {
      id: 'v5-btn-notify-bell',
      type: 'button',
      class: `v5-notify-bell-btn${notifyOpen ? ' is-open' : ''}`,
      'aria-label': unreadCount > 0 ? '跨项目后台动态（有未读）' : '跨项目后台动态',
      'aria-expanded': String(notifyOpen),
      on: {
        click: (e) => {
          e.stopPropagation?.()
          accountOpen = false
          notifyOpen = !notifyOpen
          renderTopbar()
          renderAccountPopover()
          renderNotifyPopover()
        },
      },
    }, [
      createBellSvg(d),
      h('span', { id: 'v5-notify-dot', class: `v5-notify-dot${unreadCount > 0 ? '' : ' is-hidden'}`, 'aria-hidden': 'true' }, [], d),
    ], d)

    const acctBtn = h('button', {
      id: 'v5-btn-account-monogram',
      type: 'button',
      class: `v5-user-monogram${accountOpen ? ' is-open' : ''}`,
      title: `${displayName} · 账号与额度`,
      'aria-label': '打开个人账号与额度浮层',
      'aria-expanded': String(accountOpen),
      text: monogram,
      on: {
        click: (e) => {
          e.stopPropagation?.()
          notifyOpen = false
          accountOpen = !accountOpen
          if (accountOpen) maybeRefreshWechatStatus()
          renderTopbar()
          renderNotifyPopover()
          renderAccountPopover()
        },
      },
    }, [], d)

    const updateSlot = h(
      'div',
      { id: 'v5-topbar-update-slot', class: 'v5-top-center', dataset: { updateState: 'hidden' } },
      [],
      d,
    )
    const microSlot = h(
      'div',
      { id: 'v5-topbar-micro-slot', class: 'v5-topbar-micro-slot', dataset: { updateState: 'hidden' } },
      [],
      d,
    )
    rightChildren.unshift(microSlot)
    rightChildren.push(commsBtn, h('div', { class: 'v5-notify-anchor' }, [bellBtn], d), acctBtn)
    host.appendChild(h('header', { id: 'v5-topbar', class: 'v5-topbar', role: 'banner' }, [
      leftSlot,
      updateSlot,
      h('div', { class: 'v5-top-right' }, rightChildren, d),
    ], d))
    // Render update slots AFTER mounting <header id="v5-topbar"> so layout measurements run on attached DOM
    renderUpdateSlot(updateSlot, microSlot)
  }

  function renderNotifyPopover() {
    const d = getDoc()
    const host = getNotifyHost()
    if (!d || !host) return
    if (!notifyOpen) {
      if (host.childNodes?.length > 0) clearEl(host)
      return
    }
    clearEl(host)

    const list = Array.isArray(state.crossProjectNotifications) ? state.crossProjectNotifications : []
    const hasUnread = list.some((n) => n && !n.read)

    const headEl = h('div', { class: 'v5-np-head' }, [
      h('span', { class: 'v5-np-title', text: '跨项目动态' }, [], d),
      hasUnread
        ? h('button', {
            id: 'v5-btn-notify-mark-all',
            type: 'button',
            class: 'v5-np-mark-read',
            text: '全部已读',
            on: { click: () => { markAllCrossProjectNotificationsRead(); renderTopbar(); renderNotifyPopover() } },
          }, [], d)
        : null,
    ], d)

    const listBody = list.length === 0
      ? h('div', { class: 'v5-np-empty' }, [
          h('p', { class: 'v5-np-empty-title', text: '暂无后台完成动态' }, [], d),
          h('p', { class: 'v5-np-empty-sub', text: '当你浏览其他工程仓库或个人空间时，后台完成的任务会在此静默汇总。' }, [], d),
        ], d)
      : h('div', { class: 'v5-np-list' }, list.slice(0, 12).map((item) => h('div', {
          class: `v5-np-item${item.read ? '' : ' is-unread'}`,
          dataset: { notifId: item.id, unread: item.read ? '0' : '1' },
        }, [
          h('span', { class: 'v5-np-ind', 'aria-hidden': 'true' }, [], d),
          h('div', { class: 'v5-np-content' }, [
            h('div', { class: 'v5-np-row-top' }, [
              h('span', { class: 'v5-np-proj', text: item.projectTitle || '后台工程' }, [], d),
              h('span', { class: 'v5-np-time', text: formatRelativeTimeZh(item.createdAt) || '刚刚' }, [], d),
            ], d),
            h('p', { class: 'v5-np-msg', text: item.summary || '后台任务已完成' }, [], d),
            h('div', { class: 'v5-np-link-row' }, [
              h('button', {
                type: 'button',
                class: 'v5-np-link',
                text: item.targetView === 'doc' ? '查看成稿 →' : '查看工程 →',
                on: {
                  click: () => {
                    markCrossProjectNotificationRead(item.id)
                    closePopovers()
                    onSwitchPreviewProject?.(item.projectId, {
                      tab: item.targetView || 'brief',
                      fileId: item.targetFileId || null,
                    })
                  },
                },
              }, [], d),
            ], d),
          ], d),
        ], d)), d)

    host.appendChild(h('aside', {
      id: 'v5-notify-popover',
      class: 'v5-notify-popover',
      role: 'dialog',
      'aria-label': '跨项目后台通知',
      on: { click: (e) => e.stopPropagation?.() },
    }, [
      headEl,
      listBody,
      h('div', { class: 'v5-np-foot', text: '仅在后台长任务完成或需确认时静默提醒，不打断当前输入' }, [], d),
    ], d))
  }

  function renderAccountPopover() {
    const host = getAccountHost()
    if (!host) return
    if (!accountOpen) {
      if (host.childNodes?.length > 0) clearEl(host)
      return
    }
    const subjectMatch = !wechatEndpointSubject || wechatEndpointSubject === String(state.me?.subject || '')
    const canShowWechat = isWechatBindEligible(state.me) && state.me?.wechatVaultConfigured !== false && subjectMatch
    const effectiveWechatEp = canShowWechat ? wechatEndpoint : null
    const effectiveWechatList = canShowWechat ? wechatEndpoints : []
    if (!effectiveWechatEp) { wechatEndpoint = null; wechatEndpoints = []; wechatEndpointSubject = '' }
    renderAccountPopoverInto(host, {
      doc,
      commerceKit,
      wechatEndpoint: effectiveWechatEp,
      wechatEndpoints: effectiveWechatList,
      onClose: closePopovers,
      onOpenIdentityDialog,
      onOpenBillingModal,
      onOpenAccountDrawer,
      onOpenWechatBindModal: (openOpts) => void openWechatBindModal(openOpts),
      onOpenChangelogModal: (openOpts) => void openChangelogModal(openOpts),
      onSignOut: async () => {
        wechatEndpoint = null; wechatEndpoints = []; wechatEndpointSubject = ''
        wechatBindModal.close()
        await onSignOut?.()
      },
    })
  }

  function clearToastTimer() {
    if (toastDismissTimer) {
      clearTimeout(toastDismissTimer)
      toastDismissTimer = null
    }
  }

  function dismissCrossToast() {
    clearToastTimer()
    activeToastRecord = null
    const host = getToastHost()
    if (host) clearEl(host)
  }

  function scheduleToastAutoDismiss(ms = CROSS_TOAST_DURATION_MS) {
    clearToastTimer()
    toastRemainingMs = Math.max(200, ms)
    toastStartedAt = Date.now()
    toastDismissTimer = setTimeout(() => dismissCrossToast(), toastRemainingMs)
  }

  function renderCrossToast() {
    const d = getDoc()
    const host = getToastHost()
    if (!d || !host) return
    clearEl(host)
    if (!activeToastRecord) return

    const item = activeToastRecord
    const toastEl = h('div', {
      id: 'v5-cross-toast',
      class: 'v5-cross-toast',
      role: 'status',
      'aria-live': 'polite',
      on: {
        mouseenter: () => {
          if (toastPaused) return
          toastPaused = true
          toastRemainingMs = Math.max(400, toastRemainingMs - (Date.now() - toastStartedAt))
          clearToastTimer()
          toastEl.classList.add('is-paused')
        },
        mouseleave: () => {
          if (!toastPaused || !activeToastRecord) return
          toastPaused = false
          toastEl.classList.remove('is-paused')
          scheduleToastAutoDismiss(toastRemainingMs)
        },
      },
    }, [
      h('div', { class: 'v5-ct-body' }, [
        h('div', { class: 'v5-ct-left' }, [
          h('span', { class: 'v5-ct-dot', 'aria-hidden': 'true' }, [], d),
          h('div', { class: 'v5-ct-copy' }, [
            h('div', { class: 'v5-ct-kicker', text: `${item.projectTitle || '后台工程'} · 后台完成` }, [], d),
            h('div', { class: 'v5-ct-line', text: item.summary || '后台任务已完成' }, [], d),
          ], d),
        ], d),
        h('div', { class: 'v5-ct-right' }, [
          h('button', {
            type: 'button',
            class: 'v5-ct-action',
            text: '查看 →',
            on: {
              click: () => {
                markCrossProjectNotificationRead(item.id)
                dismissCrossToast()
                renderTopbar()
                renderNotifyPopover()
                onSwitchPreviewProject?.(item.projectId, {
                  tab: item.targetView || 'brief',
                  fileId: item.targetFileId || null,
                })
              },
            },
          }, [], d),
          h('button', {
            type: 'button',
            class: 'v5-ct-close',
            'aria-label': '关闭提醒',
            text: '×',
            on: { click: () => dismissCrossToast() },
          }, [], d),
        ], d),
      ], d),
      h('div', { class: 'v5-ct-progress-track', 'aria-hidden': 'true' }, [
        h('div', { class: 'v5-ct-progress-bar' }, [], d),
      ], d),
    ], d)
    host.appendChild(toastEl)
  }

  function showCrossProjectToast(record) {
    if (!record || !record.projectId) return
    activeToastRecord = record
    toastPaused = false
    renderTopbar()
    renderNotifyPopover()
    renderCrossToast()
    scheduleToastAutoDismiss(CROSS_TOAST_DURATION_MS)
  }

  function handleCrossNotifyEvent(evt) {
    if (evt?.detail?.projectId) showCrossProjectToast(evt.detail)
  }

  function bind() {
    getDoc()?.addEventListener?.('keydown', handleGlobalKeydown)
    getDoc()?.addEventListener?.('click', handleGlobalClick)
    getWin()?.addEventListener?.('xuzhang:cross-project-notify', handleCrossNotifyEvent)
    getWin()?.addEventListener?.('xuzhang:app-update-available', handleAppUpdateEvent)
    getWin()?.addEventListener?.('xuzhang:open-changelog-modal', handleOpenChangelogEvent)
    getWin()?.addEventListener?.('xuzhang:open-wechat-bind-modal', handleOpenWechatBindEvent)
    getWin()?.addEventListener?.('xuzhang:comms-unread-change', handleCommsUnreadEvent)
  }

  function unbind() {
    getDoc()?.removeEventListener?.('keydown', handleGlobalKeydown)
    getDoc()?.removeEventListener?.('click', handleGlobalClick)
    getWin()?.removeEventListener?.('xuzhang:cross-project-notify', handleCrossNotifyEvent)
    getWin()?.removeEventListener?.('xuzhang:app-update-available', handleAppUpdateEvent)
    getWin()?.removeEventListener?.('xuzhang:open-changelog-modal', handleOpenChangelogEvent)
    getWin()?.removeEventListener?.('xuzhang:open-wechat-bind-modal', handleOpenWechatBindEvent)
    getWin()?.removeEventListener?.('xuzhang:comms-unread-change', handleCommsUnreadEvent)
    clearToastTimer()
  }

  function sync() {
    renderTopbar()
    renderAccountPopover()
    renderNotifyPopover()
  }

  return {
    bind,
    unbind,
    sync,
    openAccountPopover: () => { notifyOpen = false; accountOpen = true; maybeRefreshWechatStatus(); sync() },
    openNotifyPopover: () => { accountOpen = false; notifyOpen = true; sync() },
    closePopovers,
    showCrossProjectToast,
    dismissCrossToast,
    showUpdateAvailable,
    dismissUpdate,
    setCommsUnreadCount,
    getCommsUnreadCount: () => commsUnreadCount,
    getUpdateState: () => {
      const hash = resolveEffectiveUpdateHash()
      return {
        visible: Boolean(hash && hash !== dismissedUpdateHash),
        minimized: Boolean(hash && hash === dismissedUpdateHash),
        hasPendingUpdate: Boolean(hash),
        mode: updatePill.getMode(),
        previewOpen: updatePill.isPreviewOpen(),
        latestBuildHash: hash,
        dismissedBuildHash: dismissedUpdateHash,
      }
    },
    updatePill,
    openChangelogModal,
    closeChangelogModal: () => changelogModal.close(),
    changelogModal,
    openWechatBindModal,
    closeWechatBindModal: () => wechatBindModal.close(),
    wechatBindModal,
    isAccountOpen: () => accountOpen,
    isNotifyOpen: () => notifyOpen,
    destroy: () => { unbind(); updatePill.destroy(); changelogModal.destroy(); wechatBindModal.destroy(); closePopovers(); dismissCrossToast() },
  }
}
