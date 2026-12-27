// XuZhang (序章) V5 Zero-Jargon Minimalist WeChat Receive & Binding Modal (460x528px, Delta-W=0, Delta-H=0).
// Pure solid porcelain surface, local SVG QR code, clean poll cancellation on close/destroy, inline 2-step
// disconnect confirmation, safe DOM builders only, and strictly zero engineering jargon.

import { getPreviewProject, state } from '../../modules/state.js'
import { clearEl, createCloseSvg, h, resolveDoc, resolveWin, svgEl } from './dom-utils.js'
import { createQrSvgElement } from './qr-svg.js'

const ENDPOINTS_URL = '/api/container/v1/external-endpoints'
const QR_START_URL = '/api/external-endpoints/wechat/qr-start'
const QR_STATUS_BASE = '/api/external-endpoints/wechat/qr-status'

export const WECHAT_COPY = Object.freeze({
  title: '微信收件',
  lead: '发给微信 ClawBot 的文字、图片、语音、文件和文章链接，将自动归入项目资料。',
  footer: '仅支持与 ClawBot 1 对 1 私聊投递；单微信号限连 1 台助手',
  loadingQr: '正在生成微信二维码…',
  waitingScan: '等待微信扫码',
  scannedConfirm: '已扫码，请在手机上确认',
  needsVerify: '请在微信中查看验证码并输入',
  blockedVerify: '安全验证次数过多，请刷新二维码重试',
  expiredAction: '二维码已过期 · 点击刷新',
  connectedSuccess: '连接成功',
  connectedTitle: '微信已连接',
  pausedTitle: '微信已暂停接收',
  connectedSub: '发给 ClawBot 的资料将按下方位置自动归档',
  pausedSub: '暂停期间不会自动收取新资料，可随时恢复',
  reauthTitle: '微信连接已过期，重新扫码即可恢复',
  reauthSub: '此前设置的默认存入位置与已归档资料均已保留。',
  reauthCta: '重新扫码连接',
  unavailableTitle: '当前环境尚未开启微信收件服务',
  unavailableSub: '请联系工作空间管理员开启后再试。',
  guestTitle: '登录正式账号后即可连接微信',
  guestSub: '连接后可随时把微信里的资料发给专属助手。',
  personalInboxLabel: '先存个人收件箱',
  routingHint: '在微信消息开头加上「#项目名」，可临时指定存入其他项目。',
  pauseLabel: '暂停接收',
  resumeLabel: '恢复接收',
  disconnectLabel: '断开连接',
  disconnectPrompt: '断开后将不再接收微信发来的资料，已归档到项目或个人收件箱的文件会继续保留。',
  disconnectConfirm: '确认断开',
  cancelLabel: '取消',
})

const QR_STATUS_LABELS = Object.freeze({
  loading: WECHAT_COPY.loadingQr, waiting: WECHAT_COPY.waitingScan, scanned: WECHAT_COPY.scannedConfirm,
  needs_verify_code: WECHAT_COPY.needsVerify, confirmed: WECHAT_COPY.connectedSuccess,
  expired: '二维码已过期', blocked: '请重新获取二维码', error: '二维码加载异常',
})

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

function selectWechatEndpoint(endpoints) {
  if (!Array.isArray(endpoints)) return null
  const rank = { active: 0, reauth_required: 1, paused: 2, error: 3, pending_bind: 4 }
  const list = endpoints.filter((ep) => ep && ep.kind === 'wechat_ilink' && ep.status && ep.status !== 'revoked')
  list.sort((a, b) => (rank[a.status] ?? 9) - (rank[b.status] ?? 9))
  return list[0] || null
}

function mapFriendlyError(status) {
  if (status === 503) return WECHAT_COPY.unavailableTitle
  if (status === 401 || status === 403) return WECHAT_COPY.guestTitle
  if (status === 429) return '操作过于频繁，请稍后再试'
  return '暂时无法完成操作，请稍后重试'
}

export function createWechatBindModalController({
  doc = null, win = null, fetchImpl = null, pollDelayMs = 450, confirmedDelayMs = 650,
  onShowToast = null, onStatusChange = null, onOpenIdentityDialog = null,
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

  let openState = false, viewMode = 'loading', currentEndpoint = null
  let qrSessionId = '', qrUrl = '', qrExpiresAt = '', qrState = 'loading', verifyCodeDraft = ''
  let inlineError = '', busyAction = '', savedFeedback = false, disconnectConfirmOpen = false
  let activeGeneration = 0, pollTimer = null, transitionTimer = null, savedTimer = null, activeAbortController = null
  let overlayEl = null, headPillHostEl = null, headIconEl = null, bodyEl = null

  function cancelPendingWork() {
    activeGeneration += 1
    if (pollTimer) { clearTimeout(pollTimer); pollTimer = null }
    if (transitionTimer) { clearTimeout(transitionTimer); transitionTimer = null }
    if (activeAbortController) { try { activeAbortController.abort() } catch { /* ignore */ }; activeAbortController = null }
  }
  const clearSavedTimer = () => { if (savedTimer) { clearTimeout(savedTimer); savedTimer = null } }
  const setCurrentEndpoint = (next) => { currentEndpoint = next || null; onStatusChange?.(currentEndpoint) }

  function handleKeydownCapture(e) {
    if (!openState || !e || e.key !== 'Escape' || e.defaultPrevented) return
    e.preventDefault?.(); e.stopPropagation?.(); e.stopImmediatePropagation?.(); close()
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

  function buildTargetOptions() {
    const previewProj = getPreviewProject()
    const currentId = previewProj?.id || null
    const active = (Array.isArray(state.projects) ? state.projects : []).filter(
      (p) => p && p.id && !p.archivedAt && !p.purgedAt && p.status !== 'cancelled',
    )
    const opts = []; const seen = new Set()
    if (currentId) { opts.push({ value: currentId, label: `默认存入：《${previewProj.title || '当前项目'}》` }); seen.add(currentId) }
    for (const proj of active) {
      if (seen.has(proj.id)) continue
      seen.add(proj.id)
      opts.push({ value: proj.id, label: `存入项目：《${proj.title || '未命名项目'}》` })
    }
    const boundId = currentEndpoint?.defaultProjectId || ''
    if (boundId && !seen.has(boundId)) opts.push({ value: boundId, label: '默认存入：《已选项目》' })
    opts.push({ value: '', label: WECHAT_COPY.personalInboxLabel })
    return opts
  }

  function renderHeadBadge(d) {
    if (!headPillHostEl) return
    clearEl(headPillHostEl)
    const st = currentEndpoint?.status || ''
    headIconEl?.classList?.toggle?.('is-connected', st === 'active')
    if (st === 'active') {
      headPillHostEl.appendChild(h('span', { id: 'v5-wx-status-pill', class: 'v5-wx-head-pill is-connected' }, [
        h('span', { class: 'v5-wx-pill-dot', 'aria-hidden': 'true' }, [], d), h('span', { text: '已连接' }, [], d),
      ], d))
    } else if (st === 'paused') {
      headPillHostEl.appendChild(h('span', { id: 'v5-wx-status-pill', class: 'v5-wx-head-pill is-paused', text: '已暂停' }, [], d))
    } else if (st === 'reauth_required') {
      headPillHostEl.appendChild(h('span', { id: 'v5-wx-status-pill', class: 'v5-wx-head-pill is-reauth', text: '需重新扫码' }, [], d))
    }
  }

  function renderDisconnectArea(d) {
    if (disconnectConfirmOpen) {
      return h('div', { id: 'v5-wx-disconnect-confirm', class: 'v5-wx-disconnect-confirm' }, [
        h('p', { class: 'v5-wx-confirm-msg', text: WECHAT_COPY.disconnectPrompt }, [], d),
        h('div', { class: 'v5-wx-confirm-acts' }, [
          h('button', {
            id: 'v5-wx-disconnect-cancel', type: 'button', class: 'v5-wx-btn-ghost',
            disabled: busyAction === 'disconnect', text: WECHAT_COPY.cancelLabel,
            on: { click: () => { disconnectConfirmOpen = false; render() } },
          }, [], d),
          h('button', {
            id: 'v5-wx-disconnect-confirm-btn', type: 'button', class: 'v5-wx-btn-danger',
            disabled: busyAction === 'disconnect',
            text: busyAction === 'disconnect' ? '正在断开…' : WECHAT_COPY.disconnectConfirm,
            on: { click: () => void handleDisconnectConfirm() },
          }, [], d),
        ], d),
      ], d)
    }
    return h('div', { class: 'v5-wx-disconnect-row' }, [
      h('span', { class: 'v5-wx-helper', text: '随时可断开，已归档资料不受影响' }, [], d),
      h('button', {
        id: 'v5-wx-disconnect-btn', type: 'button', class: 'v5-wx-link-quiet v5-wx-link-danger',
        disabled: Boolean(busyAction), text: WECHAT_COPY.disconnectLabel,
        on: { click: () => { disconnectConfirmOpen = true; inlineError = ''; render() } },
      }, [], d),
    ], d)
  }

  function renderQrView(d) {
    let svgElNode = null
    let qrRenderFailed = false
    if (qrUrl) {
      try {
        svgElNode = createQrSvgElement(qrUrl, { doc: d })
      } catch {
        qrRenderFailed = true
      }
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
          on: { click: () => void startQrSession() },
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
        text: '换一张二维码', on: { click: () => void startQrSession() },
      }, [], d))
    }
    return [
      inlineError && effectiveState !== 'error' ? h('p', { id: 'v5-wx-inline-err', class: 'v5-wx-inline-err', text: inlineError }, [], d) : null,
      h('div', { class: 'v5-wx-qr-stage' }, stageChildren, d),
    ]
  }

  function renderConnectedView(d) {
    const isPaused = currentEndpoint?.status === 'paused'
    const selectedValue = currentEndpoint?.defaultProjectId || ''
    const selectEl = h('select', {
      id: 'v5-wx-target-select', class: 'v5-wx-select', 'aria-label': '默认存入位置', disabled: busyAction === 'target',
      on: { change: (e) => void handleTargetChange(String(e?.target?.value ?? '') || null) },
    }, buildTargetOptions().map((opt) => {
      const optEl = h('option', { value: opt.value, text: opt.label }, [], d)
      if (opt.value === selectedValue) { optEl.selected = true; optEl.setAttribute('selected', '') }
      return optEl
    }), d)
    selectEl.value = selectedValue

    return [
      h('div', { id: 'v5-wx-connected-band', class: 'v5-wx-state-band' }, [
        h('div', { class: 'v5-wx-state-l' }, [
          h('span', { class: `v5-wx-live-dot${isPaused ? ' is-paused' : ''}`, 'aria-hidden': 'true' }, [], d),
          h('div', {}, [
            h('div', { class: 'v5-wx-state-title', text: isPaused ? WECHAT_COPY.pausedTitle : WECHAT_COPY.connectedTitle }, [], d),
            h('div', { class: 'v5-wx-state-sub', text: isPaused ? WECHAT_COPY.pausedSub : WECHAT_COPY.connectedSub }, [], d),
          ], d),
        ], d),
        h('button', {
          id: 'v5-wx-pause-toggle', type: 'button', class: 'v5-wx-btn-ghost', disabled: busyAction === 'pause',
          text: busyAction === 'pause' ? '处理中…' : isPaused ? WECHAT_COPY.resumeLabel : WECHAT_COPY.pauseLabel,
          on: { click: () => void handleTogglePause() },
        }, [], d),
      ], d),
      h('div', { class: 'v5-wx-section' }, [
        h('label', { class: 'v5-wx-label', for: 'v5-wx-target-select' }, [
          h('span', { text: '默认存入位置' }, [], d),
          savedFeedback ? h('span', { id: 'v5-wx-saved-hint', class: 'v5-wx-saved-hint', text: '已保存' }, [], d) : null,
        ], d),
        selectEl,
        h('p', { class: 'v5-wx-helper', text: WECHAT_COPY.routingHint }, [], d),
      ], d),
      inlineError ? h('p', { id: 'v5-wx-inline-err', class: 'v5-wx-inline-err', text: inlineError }, [], d) : null,
      renderDisconnectArea(d),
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
    bodyEl.appendChild(h('p', { class: 'v5-wx-lead', text: WECHAT_COPY.lead }, [], d))
    let nodes = []
    if (viewMode === 'loading') nodes = renderNotice(d, 'v5-wx-loading', '', '正在检查微信连接状态…')
    else if (viewMode === 'guest') {
      const btn = typeof onOpenIdentityDialog === 'function'
        ? h('button', { id: 'v5-wx-login-btn', type: 'button', class: 'v5-wx-btn-primary', text: '登录账号', on: { click: () => { close(); onOpenIdentityDialog('login') } } }, [], d)
        : null
      nodes = renderNotice(d, 'v5-wx-guest-notice', WECHAT_COPY.guestTitle, WECHAT_COPY.guestSub, btn)
    } else if (viewMode === 'unavailable') nodes = renderNotice(d, 'v5-wx-unavailable-notice', WECHAT_COPY.unavailableTitle, WECHAT_COPY.unavailableSub)
    else if (viewMode === 'connected') nodes = renderConnectedView(d)
    else if (viewMode === 'reauth') {
      nodes = [
        h('div', { id: 'v5-wx-reauth-band', class: 'v5-wx-state-band is-reauth' }, [
          h('div', { class: 'v5-wx-state-title', text: WECHAT_COPY.reauthTitle }, [], d),
          h('div', { class: 'v5-wx-state-sub', text: WECHAT_COPY.reauthSub }, [], d),
        ], d),
        h('button', { id: 'v5-wx-reauth-btn', type: 'button', class: 'v5-wx-btn-primary v5-wx-btn-full', text: WECHAT_COPY.reauthCta, on: { click: () => void startQrSession() } }, [], d),
        inlineError ? h('p', { id: 'v5-wx-inline-err', class: 'v5-wx-inline-err', text: inlineError }, [], d) : null,
        renderDisconnectArea(d),
      ]
    } else nodes = renderQrView(d)
    for (const child of nodes) if (child) bodyEl.appendChild(child)
  }

  async function refreshStatus() {
    if (!state.me?.authenticated || state.me?.isGuest) { setCurrentEndpoint(null); return null }
    try { const ep = selectWechatEndpoint((await requestJson(ENDPOINTS_URL))?.endpoints); setCurrentEndpoint(ep); return ep }
    catch { return currentEndpoint }
  }

  async function startQrSession() {
    cancelPendingWork()
    const gen = activeGeneration
    viewMode = 'qr'; qrSessionId = ''; qrUrl = ''; qrExpiresAt = ''
    qrState = 'loading'; verifyCodeDraft = ''; inlineError = ''; disconnectConfirmOpen = false
    render()

    const ctrl = typeof AbortController === 'function' ? new AbortController() : null
    activeAbortController = ctrl
    try {
      const previewProj = getPreviewProject()
      const fallbackId = previewProj?.id && !previewProj.archivedAt && !previewProj.purgedAt ? previewProj.id : null
      const defaultProjectId = currentEndpoint?.defaultProjectId ?? fallbackId
      const payload = { displayName: WECHAT_COPY.title, ...(defaultProjectId ? { defaultProjectId } : {}) }
      const data = await requestJson(QR_START_URL, {
        method: 'POST', headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(payload), ...(ctrl ? { signal: ctrl.signal } : {}),
      })
      if (!openState || gen !== activeGeneration) return
      qrSessionId = String(data?.sessionId || ''); qrUrl = String(data?.qrUrl || ''); qrExpiresAt = String(data?.expiresAt || '')
      if (!qrSessionId || !qrUrl) { qrUrl = ''; qrState = 'error'; inlineError = '暂时无法获取二维码，请点击重试'; render(); return }
      // Validate QR encodability up-front so oversize/malformed URLs fail cleanly without polling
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
        if (data?.endpoint) setCurrentEndpoint(data.endpoint)
        render()
        onShowToast?.('微信已连接，可直接向 ClawBot 发送资料', 'ok', 3200)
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

  async function patchEndpoint(patch, actionKey, onDone) {
    if (!currentEndpoint?.id || busyAction) return
    busyAction = actionKey; inlineError = ''; render()
    try {
      const data = await requestJson(`${ENDPOINTS_URL}/${encodeURIComponent(currentEndpoint.id)}`, {
        method: 'PATCH', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(patch),
      })
      setCurrentEndpoint(data?.endpoint || { ...currentEndpoint, ...patch })
      onDone?.()
    } catch (err) { inlineError = mapFriendlyError(err?.status) }
    finally { busyAction = ''; if (openState) render() }
  }

  async function handleTargetChange(nextProjectId) {
    savedFeedback = false; clearSavedTimer()
    await patchEndpoint({ defaultProjectId: nextProjectId || null }, 'target', () => {
      savedFeedback = true
      savedTimer = setTimeout(() => { savedTimer = null; savedFeedback = false; if (openState) render() }, 2200)
    })
  }

  async function handleTogglePause() {
    if (!currentEndpoint?.id) return
    const nextStatus = currentEndpoint.status === 'paused' ? 'active' : 'paused'
    await patchEndpoint({ status: nextStatus }, 'pause', () => {
      onShowToast?.(nextStatus === 'paused' ? '已暂停微信自动接收' : '已恢复微信自动接收', 'info', 2400)
    })
  }

  async function handleDisconnectConfirm() {
    if (!currentEndpoint?.id || busyAction) return
    busyAction = 'disconnect'; inlineError = ''; render()
    try {
      await requestJson(`${ENDPOINTS_URL}/${encodeURIComponent(currentEndpoint.id)}`, { method: 'DELETE' })
      disconnectConfirmOpen = false; setCurrentEndpoint(null)
      onShowToast?.('已断开微信连接', 'info', 2600)
      busyAction = ''
      if (openState) await startQrSession()
    } catch (err) { inlineError = mapFriendlyError(err?.status); busyAction = ''; if (openState) render() }
  }

  async function open() {
    cancelPendingWork(); clearSavedTimer()
    openState = true; inlineError = ''; busyAction = ''; savedFeedback = false; disconnectConfirmOpen = false
    ensureMounted()
    if (!state.me?.authenticated || state.me?.isGuest) { viewMode = 'guest'; render(); return overlayEl }
    viewMode = 'loading'; render()
    const gen = activeGeneration
    try {
      const ep = selectWechatEndpoint((await requestJson(ENDPOINTS_URL))?.endpoints)
      if (!openState || gen !== activeGeneration) return overlayEl
      setCurrentEndpoint(ep)
      if (ep?.status === 'reauth_required') { viewMode = 'reauth'; render() }
      else if (ep && (ep.status === 'active' || ep.status === 'paused')) { viewMode = 'connected'; render() }
      else await startQrSession()
    } catch (err) {
      if (!openState || gen !== activeGeneration) return overlayEl
      if (err?.status === 503) { viewMode = 'unavailable'; render() }
      else if (err?.status === 401 || err?.status === 403) { viewMode = 'guest'; render() }
      else await startQrSession()
    }
    return overlayEl
  }

  function close() {
    if (!openState && !overlayEl) return
    openState = false; disconnectConfirmOpen = false; busyAction = ''
    cancelPendingWork(); clearSavedTimer()
    getWin()?.removeEventListener?.('keydown', handleKeydownCapture, true)
    getDoc()?.removeEventListener?.('keydown', handleKeydownCapture, true)
    overlayEl?.remove?.()
    overlayEl = headPillHostEl = headIconEl = bodyEl = null
  }

  return {
    open, close, isOpen: () => openState, refreshStatus, startQrSession, getEndpoint: () => currentEndpoint,
    getState: () => ({
      open: openState, viewMode, qrState, qrSessionId, qrUrl, qrExpiresAt,
      endpointStatus: currentEndpoint?.status || null,
      defaultProjectId: currentEndpoint?.defaultProjectId || null,
      disconnectConfirmOpen,
    }),
    destroy: () => { close(); currentEndpoint = null },
  }
}
