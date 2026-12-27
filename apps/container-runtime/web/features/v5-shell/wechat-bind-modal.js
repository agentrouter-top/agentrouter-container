// XuZhang (序章) V5 Zero-Jargon Multi-WeChat Receive & Main-Agent Binding Modal (460x528px, Delta-W=0, Delta-H=0).
// Pure solid porcelain surface, local SVG QR code, clean poll cancellation on close/destroy, multi-WeChat channel
// management with inline rename & 2-step disconnect confirmation, safe DOM builders only, strictly zero jargon.

import { getPreviewProject, state } from '../../modules/state.js'
import { clearEl, createCloseSvg, h, resolveDoc, resolveWin, svgEl } from './dom-utils.js'
import { createQrSvgElement } from './qr-svg.js'

const ENDPOINTS_URL = '/api/container/v1/external-endpoints'
const QR_START_URL = '/api/external-endpoints/wechat/qr-start'
const QR_STATUS_BASE = '/api/external-endpoints/wechat/qr-status'
const MAX_WECHAT_CHANNELS = 16
const OTHER_AGENT_OPT_VALUE = '__bound_other_agent__'

export function isWechatBindEligible(me = state.me) {
  return typeof me?.wechatBindEligible === 'boolean'
    ? me.wechatBindEligible
    : Boolean(me?.authenticated && !me?.isGuest)
}

export const WECHAT_COPY = Object.freeze({
  title: '微信收件',
  defaultChannelName: '微信助手',
  lead: '微信扫一扫连接后，直接把文字、图片、语音、文档或文章链接发给微信助手即可——AI 助手会自动整理归档，也能直接在微信里向你确认需求、把改好的成品链接发回微信。',
  addLead: '用另一个微信号扫一扫即可新增独立助手，不影响已连接的微信号。',
  reauthQrLead: '请使用原微信号重新扫码，确认后即刻恢复接收与回复。',
  footer: '全平台共享绑定，一次连接所有工作台通用 · 暂不支持微信合并转发聊天记录（建议截图或复制文字发送）',
  loadingQr: '正在生成微信二维码…',
  waitingScan: '等待微信扫码',
  scannedConfirm: '已扫码，请在手机上确认',
  needsVerify: '请在微信中查看验证码并输入',
  blockedVerify: '安全验证次数过多，请刷新二维码重试',
  expiredAction: '二维码已过期 · 点击刷新',
  connectedSuccess: '连接成功',
  connectedTitle: '微信已连接',
  pausedTitle: '微信已暂停接收',
  platformSharedTag: '全平台通用',
  connectedSub: '直接发消息即可自动归档与互动',
  pausedSub: '已暂停收取新消息，可随时恢复',
  reauthBadge: '需重新扫码',
  reauthTitle: '微信连接已过期，重新扫码即可恢复',
  reauthSub: '此前设置的主助手绑定与已归档资料均已保留。',
  reauthCta: '重新扫码连接',
  unavailableTitle: '当前环境尚未开启微信收件服务',
  unavailableSub: '请联系工作空间管理员开启后再试。',
  guestTitle: '登录正式账号后即可连接微信',
  guestSub: '连接后可随时把微信里的资料发给 AI 助手，并在微信里收发进展。',
  autoRouteLabel: '自动交由主助手 · 全平台通用（推荐）',
  otherAgentLabel: '已绑定其他主助手',
  bindingLabel: '绑定主助手',
  routingHint: '自动交给 AI 助手智能归类与对话，切换主助手即时生效无需重扫；消息开头加「#项目名」可临时指定。',
  pauseLabel: '暂停',
  resumeLabel: '恢复',
  renameLabel: '重命名',
  saveLabel: '保存',
  disconnectLabel: '断开',
  disconnectPrompt: '断开后将不再接收或回复该微信号的消息，已归档到项目或个人空间的资料会继续保留。',
  disconnectConfirm: '确认断开',
  cancelLabel: '取消',
  addAnotherLabel: '+ 添加另一个微信号',
  channelCapReached: '已达 16 个微信号上限',
  poolHint: '支持连接多个微信号，各自独立绑定主助手',
  backToListLabel: '← 返回已连微信号',
})

const QR_STATUS_LABELS = Object.freeze({
  loading: WECHAT_COPY.loadingQr, waiting: WECHAT_COPY.waitingScan, scanned: WECHAT_COPY.scannedConfirm,
  needs_verify_code: WECHAT_COPY.needsVerify, confirmed: WECHAT_COPY.connectedSuccess,
  expired: '二维码已过期', blocked: '请重新获取二维码', error: '二维码加载异常',
})

function createRenamePencilSvg(d) {
  return svgEl('svg', {
    class: 'v5-wx-rename-ico', viewBox: '0 0 14 14', fill: 'none', stroke: 'currentColor',
    'stroke-width': '1.35', 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true',
  }, [
    svgEl('path', { d: 'M9.8 2.2l2 2L4.9 11.1 2.3 11.7l.6-2.6L9.8 2.2z' }, [], d),
  ], d)
}

function createWechatGlyphSvg(className, d) {
  return svgEl('svg', {
    class: className, viewBox: '0 0 22 22', fill: 'none', stroke: 'currentColor',
    'stroke-width': '1.5', 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true',
  }, [
    svgEl('path', { d: 'M8.8 4.2c-3.5 0-6.3 2.4-6.3 5.4 0 1.6.8 3.1 2.1 4.1l-.5 2 2.1-1.1c.8.2 1.7.4 2.6.4.4 0 .7 0 1.1-.1' }, [], d),
    svgEl('path', { d: 'M13.6 8.5c-3 0-5.4 2-5.4 4.5s2.4 4.5 5.4 4.5c.7 0 1.4-.1 2-.3l1.8.9-.4-1.7c1.2-.8 2-2 2-3.4 0-2.5-2.4-4.5-5.4-4.5z' }, [], d),
    svgEl('circle', { cx: '11.9', cy: '12.6', r: '0.7', fill: 'currentColor', stroke: 'none' }, [], d),
    svgEl('circle', { cx: '15.3', cy: '12.6', r: '0.7', fill: 'currentColor', stroke: 'none' }, [], d),
  ], d)
}

function filterWechatEndpoints(list) {
  if (!Array.isArray(list)) return []
  return list.filter((ep) => ep && ep.kind === 'wechat_ilink' && ep.status && ep.status !== 'revoked')
}

function selectPrimaryEndpoint(list) {
  if (!Array.isArray(list) || list.length === 0) return null
  const rank = { active: 0, reauth_required: 1, paused: 2, error: 3, pending_bind: 4 }
  return [...list].sort((a, b) => (rank[a.status] ?? 9) - (rank[b.status] ?? 9))[0] || null
}

function mapFriendlyError(status) {
  if (status === 503) return WECHAT_COPY.unavailableTitle
  if (status === 401 || status === 403) return WECHAT_COPY.guestTitle
  if (status === 429) return '操作过于频繁，请稍后再试'
  return '暂时无法完成操作，请稍后重试'
}

function resolveChannelTitle(ep) {
  const raw = String(ep?.displayName || '').trim()
  return !raw || raw === WECHAT_COPY.title ? WECHAT_COPY.defaultChannelName : raw
}

export function createWechatBindModalController({
  doc = null, win = null, fetchImpl = null, pollDelayMs = 450, confirmedDelayMs = 650,
  onShowToast = null, onStatusChange = null, onOpenIdentityDialog = null, onRequestHostClose = null,
} = {}) {
  const getDoc = () => resolveDoc(doc)
  const getWin = () => resolveWin(win)

  async function requestJson(url, opts = {}) {
    const fn = typeof fetchImpl === 'function' ? fetchImpl
      : typeof getWin()?.fetch === 'function' ? (...a) => getWin().fetch(...a)
      : typeof fetch === 'function' ? (...a) => fetch(...a) : null
    if (!fn) { const e = new Error('网络暂不可用'); e.status = 0; throw e }
    const res = await fn(url, { credentials: 'same-origin', cache: 'no-store', ...opts })
    let data = null
    try { data = await res.json() } catch { data = null }
    if (!res || !res.ok) {
      const err = new Error(mapFriendlyError(res?.status))
      err.status = res?.status || 0
      err.code = data?.error?.code || (typeof data?.error === 'string' ? data.error : '')
      throw err
    }
    return data
  }

  let openState = false, embeddedMode = false, viewMode = 'loading', endpoints = [], loadedSubject = ''
  let qrSessionId = '', qrUrl = '', qrExpiresAt = '', qrState = 'loading', verifyCodeDraft = ''
  let qrFlowMode = 'initial', qrTargetEndpoint = null
  let inlineError = '', busyAction = '', savedEndpointId = '', disconnectConfirmId = ''
  let editingNameId = '', editingNameDraft = ''
  let activeGeneration = 0, pollTimer = null, transitionTimer = null, savedTimer = null, activeAbortController = null
  let overlayEl = null, headPillHostEl = null, headIconEl = null, bodyEl = null

  function requestCloseHost() {
    if (embeddedMode && typeof onRequestHostClose === 'function') {
      onRequestHostClose()
      return
    }
    close()
  }

  function cancelPendingWork() {
    activeGeneration += 1
    if (pollTimer) { clearTimeout(pollTimer); pollTimer = null }
    if (transitionTimer) { clearTimeout(transitionTimer); transitionTimer = null }
    if (activeAbortController) { try { activeAbortController.abort() } catch { /* ignore */ }; activeAbortController = null }
  }
  const clearSavedTimer = () => { if (savedTimer) { clearTimeout(savedTimer); savedTimer = null } }
  const setEndpoints = (nextList) => {
    endpoints = filterWechatEndpoints(nextList)
    onStatusChange?.(selectPrimaryEndpoint(endpoints), endpoints.slice())
  }
  const upsertLocalEndpoint = (nextEp) => {
    if (!nextEp?.id) return
    const idx = endpoints.findIndex((ep) => ep.id === nextEp.id)
    const copy = endpoints.slice()
    if (idx >= 0) copy[idx] = nextEp
    else copy.push(nextEp)
    setEndpoints(copy)
  }

  function resolveListViewMode() {
    if (endpoints.length === 0) return 'qr'
    if (endpoints.length === 1 && endpoints[0].status === 'reauth_required') return 'reauth'
    return 'connected'
  }

  function handleEscape() {
    if (!openState) return false
    if (editingNameId) { editingNameId = ''; editingNameDraft = ''; render(); return true }
    if (disconnectConfirmId) { disconnectConfirmId = ''; render(); return true }
    return false
  }

  function handleKeydownCapture(e) {
    if (!openState || embeddedMode || !e || e.key !== 'Escape' || e.defaultPrevented) return
    e.preventDefault?.(); e.stopPropagation?.(); e.stopImmediatePropagation?.()
    if (handleEscape()) return
    close()
  }

  function ensureMounted() {
    const d = getDoc()
    if (!d?.body) return false
    if (overlayEl && overlayEl.parentNode === d.body) return true
    headIconEl = createWechatGlyphSvg('v5-wx-brand-ico', d)
    headPillHostEl = h('span', { id: 'v5-wx-head-pill-host' }, [], d)
    bodyEl = h('div', { id: 'v5-wx-body', class: 'v5-wx-body' }, [], d)
    const modalEl = h('section', {
      id: 'v5-wx-modal', class: 'v5-wx-modal', role: 'dialog', 'aria-modal': 'true', 'aria-label': WECHAT_COPY.title,
      on: { click: (e) => e?.stopPropagation?.() },
    }, [
      h('header', { class: 'v5-wx-head' }, [
        h('div', { class: 'v5-wx-head-left' }, [headIconEl, h('h2', { class: 'v5-wx-title', text: WECHAT_COPY.title }, [], d), headPillHostEl], d),
        h('button', {
          id: 'v5-wx-close-btn', type: 'button', class: 'v5-wx-close', 'aria-label': '关闭微信收件', title: '关闭 (Esc)',
          on: { click: () => close() },
        }, [createCloseSvg('v5-wx-close-ico', d)], d),
      ], d),
      bodyEl,
      h('footer', { class: 'v5-wx-foot', text: WECHAT_COPY.footer }, [], d),
    ], d)
    overlayEl = h('div', { id: 'v5-wx-overlay', class: 'v5-wx-overlay', on: { click: () => close() } }, [modalEl], d)
    d.body.appendChild(overlayEl)
    getWin()?.addEventListener?.('keydown', handleKeydownCapture, true)
    d.addEventListener?.('keydown', handleKeydownCapture, true)
    return true
  }

  function buildTargetOptions(ep) {
    const previewProj = getPreviewProject()
    const currentId = previewProj?.id || null
    const active = (Array.isArray(state.projects) ? state.projects : []).filter(
      (p) => p && p.id && !p.archivedAt && !p.purgedAt && p.status !== 'cancelled',
    )
    const opts = [{ value: '', label: WECHAT_COPY.autoRouteLabel }]
    const seen = new Set()
    if (currentId) { opts.push({ value: currentId, label: `指定项目主助手：《${previewProj.title || '当前项目'}》` }); seen.add(currentId) }
    for (const proj of active) {
      if (seen.has(proj.id)) continue
      seen.add(proj.id)
      opts.push({ value: proj.id, label: `指定项目主助手：《${proj.title || '未命名项目'}》` })
    }
    const boundId = ep?.defaultProjectId || ''
    if (boundId && !seen.has(boundId)) opts.push({ value: boundId, label: '指定项目主助手：《已选项目》' })
    else if (!boundId && ep?.defaultTargetUri) opts.push({ value: OTHER_AGENT_OPT_VALUE, label: WECHAT_COPY.otherAgentLabel })
    return opts
  }

  function renderHeadBadge(d) {
    if (!headPillHostEl) return
    clearEl(headPillHostEl)
    const activeCount = endpoints.filter((ep) => ep.status === 'active').length
    const hasReauth = endpoints.some((ep) => ep.status === 'reauth_required')
    const hasPaused = endpoints.some((ep) => ep.status === 'paused')
    headIconEl?.classList?.toggle?.('is-connected', activeCount > 0)
    if (activeCount > 0) {
      headPillHostEl.appendChild(h('span', { id: 'v5-wx-status-pill', class: 'v5-wx-head-pill is-connected' }, [
        h('span', { class: 'v5-wx-pill-dot', 'aria-hidden': 'true' }, [], d),
        h('span', { text: activeCount > 1 ? `已连接 ${activeCount} 个` : '已连接' }, [], d),
      ], d))
    } else if (hasReauth) {
      headPillHostEl.appendChild(h('span', { id: 'v5-wx-status-pill', class: 'v5-wx-head-pill is-reauth', text: WECHAT_COPY.reauthBadge }, [], d))
    } else if (hasPaused) {
      headPillHostEl.appendChild(h('span', { id: 'v5-wx-status-pill', class: 'v5-wx-head-pill is-paused', text: '已暂停' }, [], d))
    }
  }

  function renderDisconnectConfirm(d, ep) {
    const isBusy = busyAction === `disconnect:${ep.id}`
    return h('div', { id: 'v5-wx-disconnect-confirm', class: 'v5-wx-disconnect-confirm', dataset: { wxConfirmEndpoint: ep.id } }, [
      h('p', { class: 'v5-wx-confirm-msg', text: WECHAT_COPY.disconnectPrompt }, [], d),
      h('div', { class: 'v5-wx-confirm-acts' }, [
        h('button', {
          id: 'v5-wx-disconnect-cancel', type: 'button', class: 'v5-wx-btn-ghost',
          disabled: isBusy, text: WECHAT_COPY.cancelLabel,
          on: { click: () => { disconnectConfirmId = ''; render() } },
        }, [], d),
        h('button', {
          id: 'v5-wx-disconnect-confirm-btn', type: 'button', class: 'v5-wx-btn-danger',
          disabled: isBusy, text: isBusy ? '正在断开…' : WECHAT_COPY.disconnectConfirm,
          on: { click: () => void handleDisconnectConfirm(ep) },
        }, [], d),
      ], d),
    ], d)
  }

  function renderQrView(d) {
    let svgElNode = null
    let qrRenderFailed = false
    if (qrUrl) {
      try { svgElNode = createQrSvgElement(qrUrl, { doc: d }) } catch { qrRenderFailed = true }
    }
    const effectiveState = qrRenderFailed ? 'error' : qrState
    const isDimmed = effectiveState === 'expired' || effectiveState === 'blocked' || effectiveState === 'error'
    const frameChildren = [
      svgElNode || h('span', { class: 'v5-wx-qr-placeholder', text: qrRenderFailed ? '二维码暂时不可用' : WECHAT_COPY.loadingQr }, [], d),
    ]
    if (isDimmed) {
      const msg = effectiveState === 'blocked'
        ? WECHAT_COPY.blockedVerify
        : effectiveState === 'error'
          ? (inlineError || '暂时无法生成二维码，请刷新重试')
          : ''
      frameChildren.push(h('div', { id: 'v5-wx-qr-mask', class: 'v5-wx-qr-mask' }, [
        msg ? h('div', { class: 'v5-wx-qr-mask-msg', text: msg }, [], d) : null,
        h('button', {
          id: 'v5-wx-qr-refresh-btn', type: 'button', class: 'v5-wx-btn-primary',
          text: effectiveState === 'expired' ? WECHAT_COPY.expiredAction : '点击刷新二维码',
          on: { click: () => void startQrSession({ mode: qrFlowMode, targetEndpoint: qrTargetEndpoint }) },
        }, [], d),
      ], d))
    }
    const stageChildren = [
      h('div', { id: 'v5-wx-qr-frame', class: `v5-wx-qr-frame${isDimmed ? ' is-dimmed' : ''}`, dataset: { qrState: effectiveState } }, frameChildren, d),
      h('div', {
        id: 'v5-wx-qr-status', role: 'status', 'aria-live': 'polite',
        class: `v5-wx-status-line${effectiveState === 'scanned' ? ' is-scanned' : ''}${effectiveState === 'confirmed' ? ' is-confirmed' : ''}`,
      }, [h('span', { class: 'v5-wx-status-dot', 'aria-hidden': 'true' }, [], d), h('span', { text: QR_STATUS_LABELS[effectiveState] || WECHAT_COPY.waitingScan }, [], d)], d),
    ]
    if (effectiveState === 'needs_verify_code') {
      stageChildren.push(h('div', { class: 'v5-wx-verify-row' }, [
        h('input', {
          id: 'v5-wx-verify-input', type: 'text', class: 'v5-wx-verify-input', placeholder: '输入手机上的验证码',
          value: verifyCodeDraft, autocomplete: 'one-time-code',
          on: {
            input: (e) => { verifyCodeDraft = String(e?.target?.value ?? '').replace(/\s+/g, '') },
            keydown: (e) => { if (e?.key === 'Enter') { e.preventDefault?.(); void submitVerifyCode() } },
          },
        }, [], d),
        h('button', {
          id: 'v5-wx-verify-submit', type: 'button', class: 'v5-wx-btn-primary', disabled: busyAction === 'verify',
          text: busyAction === 'verify' ? '验证中…' : '确认验证', on: { click: () => void submitVerifyCode() },
        }, [], d),
      ], d))
    } else if (effectiveState === 'waiting') {
      stageChildren.push(h('button', {
        id: 'v5-wx-qr-soft-refresh', type: 'button', class: 'v5-wx-link-quiet',
        text: '换一张二维码', on: { click: () => void startQrSession({ mode: qrFlowMode, targetEndpoint: qrTargetEndpoint }) },
      }, [], d))
    }

    const backBar = endpoints.length > 0
      ? h('div', { class: 'v5-wx-qr-backbar' }, [
          h('button', {
            id: 'v5-wx-qr-back-btn', type: 'button', class: 'v5-wx-link-quiet',
            text: `${WECHAT_COPY.backToListLabel}（${endpoints.length}）`,
            on: { click: () => { cancelPendingWork(); inlineError = ''; viewMode = resolveListViewMode(); render() } },
          }, [], d),
        ], d)
      : null

    return [
      backBar,
      inlineError && effectiveState !== 'error' ? h('p', { id: 'v5-wx-inline-err', class: 'v5-wx-inline-err', text: inlineError }, [], d) : null,
      h('div', { class: 'v5-wx-qr-stage' }, stageChildren, d),
    ]
  }

  function renderChannelCard(d, ep, index) {
    const isPrimary = index === 0
    const isPaused = ep.status === 'paused'
    const isReauth = ep.status === 'reauth_required'
    const isPlatformShared = ep.appScope === 'platform_shared'
    const isRenaming = editingNameId === ep.id
    const selectedValue = ep.defaultProjectId || (ep.defaultTargetUri ? OTHER_AGENT_OPT_VALUE : '')
    const selectId = isPrimary ? 'v5-wx-target-select' : `v5-wx-target-select-${index}`
    const selectEl = h('select', {
      id: selectId, class: 'v5-wx-select', 'aria-label': `${resolveChannelTitle(ep)} ${WECHAT_COPY.bindingLabel}`,
      disabled: busyAction === `target:${ep.id}`, dataset: { wxTarget: ep.id },
      on: { change: (e) => void handleTargetChange(ep, String(e?.target?.value ?? '')) },
    }, buildTargetOptions(ep).map((opt) => {
      const optEl = h('option', { value: opt.value, text: opt.label }, [], d)
      if (opt.value === selectedValue) { optEl.selected = true; optEl.setAttribute('selected', '') }
      return optEl
    }), d)
    selectEl.value = selectedValue

    const titleArea = isRenaming
      ? h('div', { class: 'v5-wx-rename-row' }, [
          h('input', {
            id: 'v5-wx-rename-input', type: 'text', class: 'v5-wx-rename-input', maxlength: '40',
            value: editingNameDraft, placeholder: WECHAT_COPY.defaultChannelName,
            on: {
              input: (e) => { editingNameDraft = String(e?.target?.value ?? '') },
              keydown: (e) => {
                if (e?.key === 'Enter') { e.preventDefault?.(); void handleSaveRename(ep) }
                else if (e?.key === 'Escape') { e.preventDefault?.(); e.stopPropagation?.(); editingNameId = ''; editingNameDraft = ''; render() }
              },
            },
          }, [], d),
          h('button', {
            id: 'v5-wx-rename-save', type: 'button', class: 'v5-wx-btn-mini-primary',
            disabled: busyAction === `rename:${ep.id}`, text: busyAction === `rename:${ep.id}` ? '…' : WECHAT_COPY.saveLabel,
            on: { click: () => void handleSaveRename(ep) },
          }, [], d),
          h('button', {
            id: 'v5-wx-rename-cancel', type: 'button', class: 'v5-wx-btn-mini-ghost',
            disabled: busyAction === `rename:${ep.id}`, text: WECHAT_COPY.cancelLabel,
            on: { click: () => { editingNameId = ''; editingNameDraft = ''; render() } },
          }, [], d),
        ], d)
      : h('div', { class: 'v5-wx-state-title-row' }, [
          h('span', { class: 'v5-wx-state-title', text: resolveChannelTitle(ep) }, [], d),
          h('button', {
            ...(isPrimary ? { id: 'v5-wx-rename-btn' } : {}), type: 'button', class: 'v5-wx-rename-ico-btn',
            dataset: { wxRename: ep.id }, disabled: Boolean(busyAction),
            title: WECHAT_COPY.renameLabel, 'aria-label': WECHAT_COPY.renameLabel,
            on: { click: () => { disconnectConfirmId = ''; editingNameId = ep.id; editingNameDraft = resolveChannelTitle(ep); inlineError = ''; render() } },
          }, [createRenamePencilSvg(d)], d),
          isPlatformShared
            ? h('span', { ...(isPrimary ? { id: 'v5-wx-scope-tag' } : {}), class: 'v5-wx-scope-tag', text: WECHAT_COPY.platformSharedTag }, [], d)
            : null,
        ], d)

    const statusLineText = isReauth
      ? WECHAT_COPY.reauthTitle
      : isPaused
        ? `${WECHAT_COPY.pausedTitle} · ${WECHAT_COPY.pausedSub}`
        : `${WECHAT_COPY.connectedTitle} · ${WECHAT_COPY.connectedSub}`

    const actionBtn = isReauth
      ? h('button', {
          type: 'button', class: 'v5-wx-btn-mini-primary', dataset: { wxReauth: ep.id }, disabled: Boolean(busyAction),
          text: '重新扫码', on: { click: () => void startQrSession({ mode: 'reauth', targetEndpoint: ep }) },
        }, [], d)
      : h('button', {
          ...(isPrimary ? { id: 'v5-wx-pause-toggle' } : {}), type: 'button', class: 'v5-wx-btn-ghost',
          dataset: { wxPause: ep.id }, disabled: busyAction === `pause:${ep.id}`,
          text: busyAction === `pause:${ep.id}` ? '处理中…' : isPaused ? WECHAT_COPY.resumeLabel : WECHAT_COPY.pauseLabel,
          on: { click: () => void handleTogglePause(ep) },
        }, [], d)

    return h('div', {
      ...(isPrimary ? { id: 'v5-wx-connected-band' } : {}),
      class: `v5-wx-channel-card${isReauth ? ' is-reauth' : ''}`,
      dataset: { wxEndpointId: ep.id, wxStatus: ep.status },
    }, [
      h('div', { class: 'v5-wx-ch-top' }, [
        h('div', { class: 'v5-wx-state-l' }, [
          h('span', { class: `v5-wx-live-dot${isPaused ? ' is-paused' : ''}${isReauth ? ' is-reauth' : ''}`, 'aria-hidden': 'true' }, [], d),
          h('div', { class: 'v5-wx-state-copy' }, [
            titleArea,
            h('div', { class: 'v5-wx-state-sub', text: statusLineText }, [], d),
          ], d),
        ], d),
        h('div', { class: 'v5-wx-ch-acts' }, [
          actionBtn,
          h('button', {
            ...(isPrimary ? { id: 'v5-wx-disconnect-btn' } : {}), type: 'button', class: 'v5-wx-link-quiet v5-wx-link-danger',
            dataset: { wxDisconnect: ep.id }, disabled: Boolean(busyAction), text: WECHAT_COPY.disconnectLabel,
            on: { click: () => { editingNameId = ''; disconnectConfirmId = ep.id; inlineError = ''; render() } },
          }, [], d),
        ], d),
      ], d),
      h('div', { class: 'v5-wx-ch-bind' }, [
        h('label', { class: 'v5-wx-label', for: selectId }, [
          h('span', { text: WECHAT_COPY.bindingLabel }, [], d),
          savedEndpointId === ep.id ? h('span', { id: 'v5-wx-saved-hint', class: 'v5-wx-saved-hint', text: '已保存' }, [], d) : null,
        ], d),
        selectEl,
      ], d),
      disconnectConfirmId === ep.id ? renderDisconnectConfirm(d, ep) : null,
    ], d)
  }

  function renderConnectedView(d) {
    const atCap = endpoints.length >= MAX_WECHAT_CHANNELS
    const footCopy = atCap
      ? WECHAT_COPY.channelCapReached
      : embeddedMode
        ? '全平台共享绑定 · 暂不支持微信合并转发聊天记录'
        : WECHAT_COPY.poolHint
    return [
      h('div', { id: 'v5-wx-channel-list', class: 'v5-wx-channel-list' }, endpoints.map((ep, idx) => renderChannelCard(d, ep, idx)), d),
      h('p', { class: 'v5-wx-helper', text: WECHAT_COPY.routingHint }, [], d),
      inlineError ? h('p', { id: 'v5-wx-inline-err', class: 'v5-wx-inline-err', text: inlineError }, [], d) : null,
      h('div', { class: 'v5-wx-pool-foot' }, [
        h('span', { class: 'v5-wx-helper', text: footCopy }, [], d),
        h('button', {
          id: 'v5-wx-add-account-btn', type: 'button', class: embeddedMode ? 'v5-wx-btn-ghost v5-sc-btn-soft' : 'v5-wx-btn-ghost',
          disabled: atCap || Boolean(busyAction), text: WECHAT_COPY.addAnotherLabel,
          on: { click: () => void startQrSession({ mode: 'add' }) },
        }, [], d),
      ], d),
    ]
  }

  function renderNotice(d, id, title, sub, cta = null) {
    return [h('div', { id, class: 'v5-wx-notice' }, [
      title ? h('p', { class: 'v5-wx-notice-title', text: title }, [], d) : null,
      sub ? h('p', { class: 'v5-wx-notice-sub', text: sub }, [], d) : null,
      cta,
    ], d)]
  }

  function render() {
    const d = getDoc()
    if (!d || !bodyEl || !openState) return
    renderHeadBadge(d); clearEl(bodyEl); bodyEl.dataset.wxView = viewMode
    const leadText = viewMode === 'qr' && qrFlowMode === 'add'
      ? WECHAT_COPY.addLead
      : viewMode === 'qr' && qrFlowMode === 'reauth'
        ? WECHAT_COPY.reauthQrLead
        : WECHAT_COPY.lead
    bodyEl.appendChild(h('p', { class: 'v5-wx-lead', text: leadText }, [], d))
    let nodes = []
    if (viewMode === 'loading') nodes = renderNotice(d, 'v5-wx-loading', '', '正在检查微信连接状态…')
    else if (viewMode === 'guest') {
      const btn = typeof onOpenIdentityDialog === 'function'
        ? h('button', { id: 'v5-wx-login-btn', type: 'button', class: 'v5-wx-btn-primary', text: '登录账号', on: { click: () => { requestCloseHost(); onOpenIdentityDialog('login') } } }, [], d)
        : null
      nodes = renderNotice(d, 'v5-wx-guest-notice', WECHAT_COPY.guestTitle, WECHAT_COPY.guestSub, btn)
    } else if (viewMode === 'unavailable') nodes = renderNotice(d, 'v5-wx-unavailable-notice', WECHAT_COPY.unavailableTitle, WECHAT_COPY.unavailableSub)
    else if (viewMode === 'connected') nodes = renderConnectedView(d)
    else if (viewMode === 'reauth') {
      const ep = endpoints[0]
      nodes = [
        h('div', { id: 'v5-wx-reauth-band', class: 'v5-wx-state-band is-reauth' }, [
          h('div', { class: 'v5-wx-state-title', text: WECHAT_COPY.reauthTitle }, [], d),
          h('div', { class: 'v5-wx-state-sub', text: WECHAT_COPY.reauthSub }, [], d),
        ], d),
        h('button', {
          id: 'v5-wx-reauth-btn', type: 'button', class: 'v5-wx-btn-primary v5-wx-btn-full',
          text: WECHAT_COPY.reauthCta, on: { click: () => void startQrSession({ mode: 'reauth', targetEndpoint: ep }) },
        }, [], d),
        inlineError ? h('p', { id: 'v5-wx-inline-err', class: 'v5-wx-inline-err', text: inlineError }, [], d) : null,
        disconnectConfirmId === ep?.id
          ? renderDisconnectConfirm(d, ep)
          : h('div', { class: 'v5-wx-pool-foot' }, [
              h('button', {
                id: 'v5-wx-add-account-btn', type: 'button', class: 'v5-wx-btn-ghost',
                disabled: Boolean(busyAction), text: WECHAT_COPY.addAnotherLabel,
                on: { click: () => void startQrSession({ mode: 'add' }) },
              }, [], d),
              h('button', {
                id: 'v5-wx-disconnect-btn', type: 'button', class: 'v5-wx-link-quiet v5-wx-link-danger',
                disabled: Boolean(busyAction), text: '断开连接',
                on: { click: () => { disconnectConfirmId = ep?.id || ''; inlineError = ''; render() } },
              }, [], d),
            ], d),
      ]
    } else nodes = renderQrView(d)
    for (const child of nodes) if (child) bodyEl.appendChild(child)
    if (embeddedMode && viewMode !== 'connected') {
      bodyEl.appendChild(h('p', { class: 'v5-sc-embed-foot', text: WECHAT_COPY.footer }, [], d))
    }
  }

  async function refreshStatus() {
    const reqSubject = String(state.me?.subject || '')
    if (!isWechatBindEligible(state.me) || state.me?.wechatVaultConfigured === false || !reqSubject) {
      loadedSubject = ''; setEndpoints([]); return null
    }
    try {
      const list = filterWechatEndpoints((await requestJson(ENDPOINTS_URL))?.endpoints)
      if (reqSubject !== String(state.me?.subject || '')) return null
      loadedSubject = reqSubject
      setEndpoints(list)
      return selectPrimaryEndpoint(list)
    } catch { return selectPrimaryEndpoint(endpoints) }
  }

  async function startQrSession({ mode = 'initial', targetEndpoint = null } = {}) {
    cancelPendingWork()
    const gen = activeGeneration
    qrFlowMode = mode
    qrTargetEndpoint = mode === 'reauth' ? targetEndpoint : null
    viewMode = 'qr'; qrSessionId = ''; qrUrl = ''; qrExpiresAt = ''
    qrState = 'loading'; verifyCodeDraft = ''; inlineError = ''; disconnectConfirmId = ''; editingNameId = ''
    render()

    const ctrl = typeof AbortController === 'function' ? new AbortController() : null
    activeAbortController = ctrl
    try {
      const data = await requestJson(QR_START_URL, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({}), ...(ctrl ? { signal: ctrl.signal } : {}),
      })
      if (!openState || gen !== activeGeneration) return
      qrSessionId = String(data?.sessionId || ''); qrUrl = String(data?.qrUrl || ''); qrExpiresAt = String(data?.expiresAt || '')
      if (!qrSessionId || !qrUrl) { qrUrl = ''; qrState = 'error'; inlineError = '暂时无法获取二维码，请点击重试'; render(); return }
      try { createQrSvgElement(qrUrl, { doc: getDoc() }) } catch {
        qrSessionId = ''; qrUrl = ''; qrState = 'error'; inlineError = '暂时无法生成二维码，请刷新重试'; render(); return
      }
      qrState = 'waiting'; render(); scheduleNextPoll(gen)
    } catch (err) {
      if (!openState || gen !== activeGeneration || err?.name === 'AbortError') return
      qrSessionId = ''; qrUrl = ''
      if (err?.status === 503 || err?.code === 'credential_vault_unconfigured') { viewMode = 'unavailable'; render(); return }
      if (err?.status === 401 || err?.status === 403) { viewMode = 'guest'; render(); return }
      qrState = 'error'; inlineError = mapFriendlyError(err?.status); render()
    }
  }

  function scheduleNextPoll(gen) {
    if (!openState || gen !== activeGeneration) return
    if (pollTimer) clearTimeout(pollTimer)
    pollTimer = setTimeout(() => { pollTimer = null; void pollQrStatusOnce(gen) }, Math.max(0, Number(pollDelayMs) || 0))
  }

  async function pollQrStatusOnce(gen, verifyCode = '') {
    if (!openState || gen !== activeGeneration || !qrSessionId) return
    const ctrl = typeof AbortController === 'function' ? new AbortController() : null
    activeAbortController = ctrl
    const qs = verifyCode ? `?verifyCode=${encodeURIComponent(verifyCode)}` : ''
    try {
      const data = await requestJson(`${QR_STATUS_BASE}/${encodeURIComponent(qrSessionId)}${qs}`, ctrl ? { signal: ctrl.signal } : {})
      if (!openState || gen !== activeGeneration) return
      const nextStatus = String(data?.status || 'waiting')
      if (nextStatus === 'confirmed') {
        qrState = 'confirmed'
        if (data?.endpoint) upsertLocalEndpoint(data.endpoint)
        render()
        onShowToast?.('微信已连接，直接发消息给微信助手即可', 'ok', 3200)
        const delay = Math.max(0, Number(confirmedDelayMs) || 0)
        if (delay === 0) { viewMode = 'connected'; render() }
        else transitionTimer = setTimeout(() => { transitionTimer = null; if (openState && gen === activeGeneration) { viewMode = 'connected'; render() } }, delay)
        return
      }
      if (nextStatus === 'expired' || nextStatus === 'blocked' || nextStatus === 'needs_verify_code') { qrState = nextStatus; render(); return }
      qrState = nextStatus === 'scanned' ? 'scanned' : 'waiting'
      render(); scheduleNextPoll(gen)
    } catch (err) {
      if (!openState || gen !== activeGeneration || err?.name === 'AbortError') return
      if (err?.status === 404 || err?.status === 410) { qrState = 'expired'; render(); return }
      if (err?.status === 503 || err?.code === 'credential_vault_unconfigured') { viewMode = 'unavailable'; render(); return }
      qrState = 'error'; inlineError = '连接暂时中断，请刷新重试'; render()
    }
  }

  async function submitVerifyCode() {
    const code = String(verifyCodeDraft || '').trim()
    if (!code) { inlineError = '请输入手机上显示的验证码'; render(); return }
    inlineError = ''; busyAction = 'verify'; render()
    const gen = activeGeneration
    try { await pollQrStatusOnce(gen, code) }
    finally { if (gen === activeGeneration) { busyAction = ''; render() } }
  }

  function flashSaved(epId) {
    clearSavedTimer()
    savedEndpointId = epId
    savedTimer = setTimeout(() => { savedTimer = null; savedEndpointId = ''; if (openState) render() }, 2200)
  }

  async function patchEndpoint(ep, patch, actionKey, onDone) {
    if (!ep?.id || busyAction) return
    busyAction = `${actionKey}:${ep.id}`; inlineError = ''; render()
    try {
      const data = await requestJson(`${ENDPOINTS_URL}/${encodeURIComponent(ep.id)}`, {
        method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(patch),
      })
      const fallback = { ...ep, ...patch, ...(patch.defaultProjectId === null ? { defaultTargetUri: null } : {}) }
      upsertLocalEndpoint(data?.endpoint || fallback)
      onDone?.()
    } catch (err) { inlineError = mapFriendlyError(err?.status) }
    finally { busyAction = ''; if (openState) render() }
  }

  async function handleTargetChange(ep, rawVal) {
    if (rawVal === OTHER_AGENT_OPT_VALUE) return
    savedEndpointId = ''; clearSavedTimer()
    const patch = rawVal ? { defaultProjectId: rawVal } : { defaultProjectId: null, defaultTargetUri: null }
    await patchEndpoint(ep, patch, 'target', () => flashSaved(ep.id))
  }

  async function handleSaveRename(ep) {
    const trimmed = String(editingNameDraft || '').trim().slice(0, 40)
    if (!trimmed) { inlineError = '请输入微信号名称'; render(); return }
    await patchEndpoint(ep, { displayName: trimmed }, 'rename', () => {
      editingNameId = ''; editingNameDraft = ''; flashSaved(ep.id)
    })
  }

  async function handleTogglePause(ep) {
    if (!ep?.id) return
    const nextStatus = ep.status === 'paused' ? 'active' : 'paused'
    await patchEndpoint(ep, { status: nextStatus }, 'pause', () => {
      onShowToast?.(nextStatus === 'paused' ? '已暂停微信自动接收' : '已恢复微信自动接收', 'info', 2400)
    })
  }

  async function handleDisconnectConfirm(ep) {
    if (!ep?.id || busyAction) return
    busyAction = `disconnect:${ep.id}`; inlineError = ''; render()
    try {
      await requestJson(`${ENDPOINTS_URL}/${encodeURIComponent(ep.id)}`, { method: 'DELETE' })
      disconnectConfirmId = ''
      if (editingNameId === ep.id) editingNameId = ''
      setEndpoints(endpoints.filter((item) => item.id !== ep.id))
      onShowToast?.('已断开微信连接', 'info', 2600)
      busyAction = ''
      if (!openState) return
      if (endpoints.length === 0) await startQrSession({ mode: 'initial' })
      else { viewMode = resolveListViewMode(); render() }
    } catch (err) { inlineError = mapFriendlyError(err?.status); busyAction = ''; if (openState) render() }
  }

  async function hydrateOpenFlow() {
    const reqSubject = String(state.me?.subject || '')
    if (loadedSubject && loadedSubject !== reqSubject) {
      endpoints = []; verifyCodeDraft = ''; loadedSubject = ''
    }
    if (!isWechatBindEligible(state.me)) { viewMode = 'guest'; render(); return }
    if (state.me?.wechatVaultConfigured === false) { setEndpoints([]); viewMode = 'unavailable'; render(); return }
    viewMode = 'loading'; render()
    const gen = activeGeneration
    try {
      const list = filterWechatEndpoints((await requestJson(ENDPOINTS_URL))?.endpoints)
      if (!openState || gen !== activeGeneration) return
      if (reqSubject && reqSubject !== String(state.me?.subject || '')) return
      loadedSubject = reqSubject
      setEndpoints(list)
      if (list.length === 0) await startQrSession({ mode: 'initial' })
      else { viewMode = resolveListViewMode(); render() }
    } catch (err) {
      if (!openState || gen !== activeGeneration) return
      if (err?.status === 503) { viewMode = 'unavailable'; render() }
      else if (err?.status === 401 || err?.status === 403) { viewMode = 'guest'; render() }
      else await startQrSession({ mode: 'initial' })
    }
  }

  function resetSessionState() {
    close()
    loadedSubject = ''; verifyCodeDraft = ''; qrSessionId = ''; qrUrl = ''; qrExpiresAt = ''
    inlineError = ''
    setEndpoints([])
  }

  async function mountEmbedded(containerEl) {
    if (!containerEl) return null
    cancelPendingWork(); clearSavedTimer()
    if (overlayEl) { overlayEl.remove?.(); overlayEl = null }
    getWin()?.removeEventListener?.('keydown', handleKeydownCapture, true)
    getDoc()?.removeEventListener?.('keydown', handleKeydownCapture, true)
    embeddedMode = true; openState = true
    headPillHostEl = null; headIconEl = null; bodyEl = containerEl
    inlineError = ''; busyAction = ''; savedEndpointId = ''; disconnectConfirmId = ''; editingNameId = ''
    await hydrateOpenFlow()
    return containerEl
  }

  function unmountEmbedded() {
    if (!embeddedMode && !openState) return
    openState = false; embeddedMode = false
    disconnectConfirmId = ''; editingNameId = ''; busyAction = ''
    cancelPendingWork(); clearSavedTimer()
    if (bodyEl) clearEl(bodyEl)
    bodyEl = null
  }

  async function open() {
    cancelPendingWork(); clearSavedTimer()
    embeddedMode = false; openState = true
    inlineError = ''; busyAction = ''; savedEndpointId = ''; disconnectConfirmId = ''; editingNameId = ''
    ensureMounted()
    await hydrateOpenFlow()
    return overlayEl
  }

  function close() {
    if (embeddedMode) { unmountEmbedded(); return }
    if (!openState && !overlayEl) return
    openState = false; disconnectConfirmId = ''; editingNameId = ''; busyAction = ''
    cancelPendingWork(); clearSavedTimer()
    getWin()?.removeEventListener?.('keydown', handleKeydownCapture, true)
    getDoc()?.removeEventListener?.('keydown', handleKeydownCapture, true)
    overlayEl?.remove?.()
    overlayEl = headPillHostEl = headIconEl = bodyEl = null
  }

  return {
    open, close, mountEmbedded, unmountEmbedded, handleEscape, resetSessionState,
    isOpen: () => openState, refreshStatus, startQrSession,
    getEndpoint: () => selectPrimaryEndpoint(endpoints),
    getEndpoints: () => endpoints.slice(),
    getState: () => {
      const primary = selectPrimaryEndpoint(endpoints)
      return {
        open: openState, embedded: embeddedMode, viewMode, qrState, qrSessionId, qrUrl, qrExpiresAt,
        endpointStatus: primary?.status || null,
        appScope: primary?.appScope || null,
        defaultProjectId: primary?.defaultProjectId || null,
        endpointCount: endpoints.length,
        disconnectConfirmOpen: Boolean(disconnectConfirmId),
        disconnectConfirmId, editingNameId,
      }
    },
    destroy: () => { resetSessionState() },
  }
}
