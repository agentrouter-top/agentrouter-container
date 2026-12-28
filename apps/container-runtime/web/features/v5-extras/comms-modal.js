// XuZhang V5 Fixed-Geometry 920x640px Floating Porcelain Bidirectional Platform Comms Modal.
// Strictly fixed outer frame (`width: min(920px, 92vw); height: min(640px, 84vh)`, Delta-W=0, Delta-H=0),
// 2-pane editorial layout (244px left thread list + right structured timeline stream),
// dedicated scoped `createC3Composer` mounted inside fixed footer with `tone="feedback" | "iteration"`
// (calls `composer.setTone?.(tone)` with graceful CSS fallback `is-tone-feedback` / `is-tone-iteration`).
// Wired 1:1 to live `GET/POST /api/container/v1/threads` & `/threads/:id/messages`.
// STRICT CRAFT & SECURITY: Pure DOM builders ONLY; solid porcelain surface, zero raw HTML sinks.

import { createC3Composer } from '../v5-stream/c3-composer.js'
import { createPlatformThread, getPlatformThread, listPlatformThreads, postPlatformThreadMessage } from './api-extras.js'
import { RATING_LABELS_ZH, renderCommsLightbox, renderCommsRichBlock } from './comms-blocks.js'
import { appendInlineMarkdown, clearEl, dispatchWindowEvent, h, resolveDoc, resolveWin, svgEl } from './dom-utils.js'

const CHANNEL_FILTERS = Object.freeze([
  { id: 'all', label: '全部' },
  { id: 'feedback', label: '反馈' },
  { id: 'iteration', label: '迭代' },
  { id: 'notice', label: '通知' },
])

const CREATE_KINDS = Object.freeze([
  { id: 'feedback', label: 'feedback · 问题反馈' },
  { id: 'design_cocreate', label: 'design_cocreate · 方案共创' },
  { id: 'support', label: 'support · 使用支持' },
])

const resolveThreadChannel = (kind) => (kind === 'iteration_request' ? 'iteration' : kind === 'rating' || kind === 'outreach' ? 'notice' : 'feedback')
const resolveChannelTag = (kind) => ({ iteration_request: '迭代', rating: '回访', outreach: '通知', design_cocreate: '共创', support: '支持' }[kind] || '反馈')

function deriveThreadCode(thread) {
  const pre = { iteration_request: 'ITR', rating: 'SUR', outreach: 'SUR', design_cocreate: 'DES', support: 'SUP' }[thread?.kind] || 'FBK'
  const rawId = String(thread?.id || '').replace(/^thr_/, '').slice(0, 4).toUpperCase() || '0001'
  return `${pre}-${rawId}`
}

function resolveThreadStatusMeta(status, isOwner) {
  if (status === 'awaiting_user') return { label: '待你确认', tone: 'indigo', dot: 'indigo' }
  if (status === 'awaiting_platform') return { label: '待平台回复', tone: isOwner ? 'amber' : 'indigo', dot: isOwner ? 'amber' : 'indigo' }
  if (status === 'resolved') return { label: '已解决闭环', tone: 'pine', dot: 'pine' }
  if (status === 'archived') return { label: '已归档', tone: 'muted', dot: 'muted' }
  return { label: isOwner ? 'Swarm 协同中' : '处理中', tone: isOwner ? 'amber' : 'indigo', dot: isOwner ? 'amber' : 'indigo' }
}

function formatShortTime(iso) {
  if (!iso) return ''
  const ts = Date.parse(iso)
  if (!Number.isFinite(ts)) return ''
  const d = new Date(ts)
  const hh = String(d.getHours()).padStart(2, '0')
  const mm = String(d.getMinutes()).padStart(2, '0')
  return d.toDateString() === new Date().toDateString() ? `${hh}:${mm}` : `${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')} ${hh}:${mm}`
}

function createCommsHeaderIconSvg(d) {
  return svgEl('svg', { width: '13', height: '13', viewBox: '0 0 16 16', fill: 'none', stroke: 'currentColor', 'stroke-width': '1.5', 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true' }, [
    svgEl('rect', { x: '2', y: '2.4', width: '12', height: '11.2', rx: '2' }, [], d),
    svgEl('path', { d: 'M5 6h6M5 9.2h4' }, [], d),
  ], d)
}

export function createCommsModalController({
  doc = null,
  win = null,
  fetchImpl = null,
  getUserContext = null,
  getActiveProjectContext = null,
  onUnreadChange = null,
  onShowToast = null,
  onReloadForUpdate = null,
  createComposerImpl = null,
} = {}) {
  const getDoc = () => resolveDoc(doc)
  const getWin = () => resolveWin(win)
  const makeComposer = typeof createComposerImpl === 'function' ? createComposerImpl : createC3Composer

  let openState = false
  let loadingThreads = false
  let loadingMessages = false
  let submittingReply = false
  let submittingCreate = false
  let channelFilter = 'all'
  let threads = []
  let unreadTotal = 0
  let activeThreadId = null
  const messagesByThread = new Map()
  let creatingMode = null // null | 'feedback' | 'iteration'
  let createDraftKind = 'feedback'
  let createTitleDraft = ''
  let createBodyDraft = ''
  let formError = ''
  let loadError = ''
  let lightboxState = null

  let scrimEl = null
  let lightboxHostEl = null
  let leftFilterEl = null
  let leftListEl = null
  let leftFootEl = null
  let rightPaneEl = null
  let streamScrollEl = null
  let composerInstance = null
  let composerHostEl = null
  let composerWrapEl = null
  let toneBarEl = null
  let mountedFooterThreadId = null
  let mountedFooterTone = null

  const getUser = () => {
    const u = typeof getUserContext === 'function' ? getUserContext() : null
    return { authenticated: Boolean(u?.authenticated), subject: String(u?.subject || ''), displayName: String(u?.displayName || ''), isExplicitOperator: Boolean(u?.isExplicitOperator) }
  }
  const getActiveProject = () => {
    const p = typeof getActiveProjectContext === 'function' ? getActiveProjectContext() : null
    return { projectId: p?.projectId || null, projectTitle: String(p?.projectTitle || '') }
  }
  const getActiveThread = () => (activeThreadId && threads.find((t) => t && t.id === activeThreadId)) || threads[0] || null
  const getFilteredThreads = () => (channelFilter === 'all' ? threads : threads.filter((t) => resolveThreadChannel(t?.kind) === channelFilter))

  function setUnreadTotal(next) {
    const n = Math.max(0, Number(next) || 0)
    if (n === unreadTotal) return
    unreadTotal = n
    onUnreadChange?.(unreadTotal)
  }

  function upsertThreadInList(nextThread) {
    if (!nextThread?.id) return
    const idx = threads.findIndex((t) => t && t.id === nextThread.id)
    if (idx >= 0) threads[idx] = nextThread
    else threads = [nextThread, ...threads]
    setUnreadTotal(threads.reduce((acc, t) => acc + Math.max(0, Number(t?.unreadByUserCount || 0)), 0))
  }

  function destroyModalComposer() {
    try { composerInstance?.destroy?.() } catch { /* ignore */ }
    composerInstance = null
    composerHostEl = null
    composerWrapEl = null
    toneBarEl = null
    mountedFooterThreadId = null
    mountedFooterTone = null
  }

  function renderLightboxLayer() {
    const d = getDoc()
    if (!d || !lightboxHostEl) return
    clearEl(lightboxHostEl)
    if (!lightboxState) return
    const el = renderCommsLightbox(lightboxState, {
      doc: d,
      onSwitch: (idx) => { if (lightboxState) { lightboxState = { ...lightboxState, activeIdx: idx }; renderLightboxLayer() } },
      onClose: () => { lightboxState = null; renderLightboxLayer() },
    })
    if (el) lightboxHostEl.appendChild(el)
  }

  function handleGlobalKeydown(e) {
    if (!openState || e.key !== 'Escape') return
    e.preventDefault?.()
    if (lightboxState) { lightboxState = null; renderLightboxLayer(); return }
    close()
  }

  function ensureShellMounted() {
    const d = getDoc()
    if (!d?.body) return false
    if (scrimEl && scrimEl.parentNode === d.body) return true

    leftFilterEl = h('div', { id: 'v5x-cw-filter-bar', class: 'v5x-cw-filter-bar' }, [], d)
    leftListEl = h('div', { id: 'v5x-cw-thread-list', class: 'v5x-cw-thread-list' }, [], d)
    leftFootEl = h('div', { id: 'v5x-cw-left-foot', class: 'v5x-cw-left-foot' }, [], d)
    rightPaneEl = h('section', { id: 'v5x-cw-right', class: 'v5x-cw-right' }, [], d)

    const windowEl = h('section', { id: 'v5x-comms-window', class: 'v5x-comms-window', on: { click: (e) => e?.stopPropagation?.() } }, [
      h('div', { class: 'v5x-cw-chrome' }, [
        h('div', { class: 'v5x-cw-chrome-l' }, [
          h('span', { class: 'v5x-cw-badge-icon' }, [createCommsHeaderIconSvg(d)], d),
          h('span', { class: 'v5x-cw-title', text: '平台联络中心' }, [], d),
          h('span', { class: 'v5x-cw-proto-pill', text: 'platform_threads · v2.1' }, [], d),
        ], d),
        h('div', { class: 'v5x-cw-chrome-r' }, [
          h('button', { id: 'v5x-comms-refresh', type: 'button', class: 'v5x-cw-micro-btn', text: '刷新', on: { click: () => void refreshThreads({ reloadActive: true }) } }, [], d),
          h('button', { id: 'v5x-comms-close', type: 'button', class: 'v5x-cw-close-btn', 'aria-label': '关闭平台联络窗口', title: '关闭 (Esc)', text: '×', on: { click: () => close() } }, [], d),
        ], d),
      ], d),
      h('div', { class: 'v5x-cw-body' }, [
        h('aside', { class: 'v5x-cw-left' }, [leftFilterEl, leftListEl, leftFootEl], d),
        rightPaneEl,
      ], d),
    ], d)

    scrimEl = h('div', { id: 'v5x-comms-scrim', class: 'v5x-comms-scrim', role: 'dialog', 'aria-modal': 'true', 'aria-label': '平台联络中心', on: { click: () => close() } }, [windowEl], d)
    lightboxHostEl = h('div', { id: 'v5x-comms-lightbox-host' }, [], d)
    d.body.appendChild(scrimEl)
    d.body.appendChild(lightboxHostEl)
    d.addEventListener?.('keydown', handleGlobalKeydown)
    return true
  }

  function renderLeftPane() {
    const d = getDoc()
    if (!d || !leftFilterEl || !leftListEl || !leftFootEl) return

    clearEl(leftFilterEl)
    for (const f of CHANNEL_FILTERS) {
      leftFilterEl.appendChild(h('button', {
        type: 'button', class: `v5x-cw-filter-tab${channelFilter === f.id ? ' is-active' : ''}`, dataset: { cwFilter: f.id },
        text: f.label, on: { click: () => { channelFilter = f.id; renderLeftPane() } },
      }, [], d))
    }

    clearEl(leftListEl)
    const visible = getFilteredThreads()
    if (loadingThreads && threads.length === 0) {
      leftListEl.appendChild(h('div', { class: 'v5x-cw-empty-list', text: '正在加载联络单…' }, [], d))
    } else if (loadError && threads.length === 0) {
      leftListEl.appendChild(h('div', { class: 'v5x-cw-empty-list', text: loadError }, [], d))
    } else if (visible.length === 0) {
      leftListEl.appendChild(h('div', { class: 'v5x-cw-empty-list', text: '当前频道暂无联络单，可点击下方按钮发起新联络。' }, [], d))
    } else {
      for (const thr of visible) {
        const isOwner = thr.kind === 'iteration_request'
        const isActive = !creatingMode && thr.id === activeThreadId
        const sm = resolveThreadStatusMeta(thr.status, isOwner)
        const tagCls = isOwner ? ' is-amber' : thr.status === 'resolved' ? ' is-pine' : ''
        const unread = Math.max(0, Number(thr.unreadByUserCount || 0))
        leftListEl.appendChild(h('button', {
          type: 'button',
          class: `v5x-cw-trow${isActive ? ' is-active' : ''}${isOwner ? ' is-owner' : ''}`,
          dataset: { threadId: thr.id },
          on: { click: () => void selectThread(thr.id) },
        }, [
          h('div', { class: 'v5x-cw-trow-top' }, [
            h('span', { class: 'v5x-cw-trow-idgrp' }, [
              h('span', { class: `v5x-cw-sdot is-${sm.dot}`, 'aria-hidden': 'true' }, [], d),
              h('span', { class: 'v5x-cw-trow-code', text: `#${deriveThreadCode(thr)}` }, [], d),
              h('span', { class: `v5x-cw-trow-tag${tagCls}`, text: resolveChannelTag(thr.kind) }, [], d),
            ], d),
            h('span', { class: 'v5x-cw-trow-time', text: formatShortTime(thr.lastMessageAt || thr.updatedAt) }, [], d),
          ], d),
          h('div', { class: 'v5x-cw-trow-title', text: thr.title || '未命名联络单' }, [], d),
          h('div', { class: 'v5x-cw-trow-bot' }, [
            h('span', { class: 'v5x-cw-trow-sub', text: sm.label }, [], d),
            unread > 0 ? h('span', { class: 'v5x-cw-unread', text: String(unread) }, [], d) : null,
          ], d),
        ], d))
      }
    }

    clearEl(leftFootEl)
    const openCreate = (mode) => {
      creatingMode = mode
      createDraftKind = mode === 'iteration' ? 'iteration_request' : 'feedback'
      formError = ''
      destroyModalComposer()
      renderLeftPane()
      renderRightPane()
    }
    leftFootEl.appendChild(h('button', {
      id: 'v5x-comms-new-btn', type: 'button', class: `v5x-cw-new-btn${creatingMode === 'feedback' ? ' is-active' : ''}`,
      text: '+ 发起新联络', on: { click: () => openCreate('feedback') },
    }, [], d))
    if (getUser().isExplicitOperator) {
      leftFootEl.appendChild(h('button', {
        id: 'v5x-comms-new-iter-btn', type: 'button', class: `v5x-cw-new-btn is-owner${creatingMode === 'iteration' ? ' is-active' : ''}`,
        text: '⚡ 发起产品迭代', on: { click: () => openCreate('iteration') },
      }, [], d))
    }
  }

  function renderCreateThreadPane() {
    const d = getDoc()
    if (!d || !rightPaneEl) return
    destroyModalComposer()
    clearEl(rightPaneEl)

    const isIter = creatingMode === 'iteration'
    const proj = getActiveProject()
    const exitCreate = () => { creatingMode = null; formError = ''; renderLeftPane(); renderRightPane() }

    const head = h('div', { class: `v5x-cw-thead${isIter ? ' is-owner' : ''}` }, [
      h('div', { class: 'v5x-cw-th-r1' }, [
        h('span', { class: 'v5x-cw-th-ids' }, [h('span', { class: 'v5x-cw-id-chip', text: isIter ? 'NEW · owner.iteration_request' : 'NEW · platform_thread' }, [], d)], d),
        h('button', { type: 'button', class: 'v5x-cw-micro-btn', text: '返回联络流', on: { click: exitCreate } }, [], d),
      ], d),
      h('h2', { class: 'v5x-cw-th-title', text: isIter ? '发起产品自迭代信号（直达主控台 Swarm）' : '发起新的平台联络单' }, [], d),
      h('div', { class: 'v5x-cw-th-meta' }, [h('span', { text: proj.projectId ? `自动关联当前项目：${proj.projectTitle || proj.projectId}` : '提交后自动生成标准平台联络单并保持定框视图' }, [], d)], d),
    ], d)

    const kindPills = isIter
      ? [h('button', { type: 'button', class: 'v5x-cw-kind-pill is-owner is-active', text: 'iteration_request · 产品迭代' }, [], d)]
      : CREATE_KINDS.map((k) => h('button', {
          type: 'button', class: `v5x-cw-kind-pill${createDraftKind === k.id ? ' is-active' : ''}`, dataset: { createKind: k.id },
          text: k.label, on: { click: () => { createDraftKind = k.id; renderCreateThreadPane() } },
        }, [], d))

    const form = h('form', { id: 'v5x-comms-create-form', class: 'v5x-cw-create-form', on: { submit: (e) => { e?.preventDefault?.(); void handleSubmitCreateThread() } } }, [
      h('div', { class: 'v5x-cw-field' }, [h('label', { text: '联络频道类型' }, [], d), h('div', { class: 'v5x-cw-kind-pills' }, kindPills, d)], d),
      h('div', { class: 'v5x-cw-field' }, [
        h('label', { for: 'v5x-comms-create-title', text: '联络主题' }, [], d),
        h('input', {
          id: 'v5x-comms-create-title', class: 'v5x-cw-input', type: 'text', value: createTitleDraft,
          placeholder: isIter ? '例：优化文档渲染引擎与定框联络浮窗体验' : '例：导出文档时表格最后一行偶发截断',
          on: { input: (e) => { createTitleDraft = String(e?.target?.value ?? '') } },
        }, [], d),
      ], d),
      h('div', { class: 'v5x-cw-field' }, [
        h('label', { for: 'v5x-comms-create-body', text: '详细说明' }, [], d),
        h('textarea', {
          id: 'v5x-comms-create-body', class: 'v5x-cw-textarea', value: createBodyDraft,
          placeholder: '请描述具体场景、预期效果或需要平台协助的事项…',
          on: { input: (e) => { createBodyDraft = String(e?.target?.value ?? '') } },
        }, [], d),
      ], d),
      formError ? h('p', { id: 'v5x-comms-form-error', class: 'v5x-cw-form-error', text: formError }, [], d) : null,
      h('div', { class: 'v5x-cw-form-actions' }, [
        h('button', { type: 'button', class: 'v5x-ck-btn', text: '取消', on: { click: exitCreate } }, [], d),
        h('button', {
          id: 'v5x-comms-create-submit', type: 'submit', class: `v5x-ck-btn ${isIter ? 'is-amber' : 'is-primary'}`,
          disabled: submittingCreate, text: submittingCreate ? '提交中…' : isIter ? '⚡ 派发迭代信号并创建' : '提交并创建联络单',
        }, [], d),
      ], d),
    ], d)

    rightPaneEl.appendChild(head)
    rightPaneEl.appendChild(h('div', { class: 'v5x-cw-stream' }, [form], d))
  }

  async function handleSubmitCreateThread() {
    if (submittingCreate) return
    const title = createTitleDraft.trim()
    const body = createBodyDraft.trim()
    if (!title) { formError = '请填写联络主题'; renderCreateThreadPane(); return }
    submittingCreate = true
    formError = ''
    renderCreateThreadPane()
    try {
      const isIter = creatingMode === 'iteration'
      const proj = getActiveProject()
      const metaItems = [
        { label: '发起渠道', value: isIter ? 'Owner 自迭代' : '平台联络中心', tone: isIter ? 'warn' : 'info' },
        ...(proj.projectId ? [{ label: '关联项目', value: proj.projectTitle || proj.projectId, tone: 'neutral' }] : []),
      ]
      const res = await createPlatformThread({
        kind: isIter ? 'iteration_request' : createDraftKind,
        title,
        priority: isIter ? 'high' : 'medium',
        ...(proj.projectId ? { projectId: proj.projectId } : {}),
        body: body || title,
        richBlocks: [{ type: 'metadata_pills', items: metaItems }],
      }, { fetchImpl })

      if (res?.thread?.id) {
        upsertThreadInList(res.thread)
        if (res.message) messagesByThread.set(res.thread.id, [res.message])
        activeThreadId = res.thread.id
      }
      creatingMode = null
      createTitleDraft = ''
      createBodyDraft = ''
      channelFilter = 'all'
      onShowToast?.(isIter ? '已派发产品迭代信号并建立联络单' : '已创建平台联络单', 'ok')
      renderLeftPane()
      renderRightPane({ scrollToBottom: true })
    } catch (err) {
      formError = err?.message || '创建联络单失败，请稍后重试'
      renderCreateThreadPane()
    } finally {
      submittingCreate = false
    }
  }

  async function handleBlockAction(evt, thread) {
    if (!evt || !thread?.id) return
    if (evt.action === 'zoom_media') {
      lightboxState = { title: evt.title || '视觉证据检视', activeIdx: Number(evt.index) || 0, items: Array.isArray(evt.items) ? evt.items : [] }
      renderLightboxLayer()
      return
    }
    if (evt.action === 'jump_citation') {
      dispatchWindowEvent('xuzhang:comms-citation-jump', { threadId: thread.id, sourceKind: evt.block?.sourceKind || 'doc_passage', sourceRef: evt.block?.sourceRef || '', jumpHref: evt.block?.jumpHref || null }, getWin())
      onShowToast?.(`已定位引用源：${evt.block?.sourceRef || '文档片段'}`, 'info')
      return
    }
    if (evt.action === 'gate_refresh') {
      if (typeof onReloadForUpdate === 'function') onReloadForUpdate({ source: 'comms_modal', threadId: thread.id })
      else getWin()?.location?.reload?.()
      return
    }
    if (evt.action === 'gate_followup') {
      composerInstance?.focus?.()
      onShowToast?.('请在下方反馈输入框继续补充问题细节', 'info')
      return
    }
    if (submittingReply) return

    if (evt.action === 'rate') {
      const score = Number(evt.value)
      if (!Number.isInteger(score) || score < 1 || score > 5) return
      const lbl = evt.block?.labels?.[String(score)] || RATING_LABELS_ZH[score] || ''
      await sendThreadReply(thread, {
        body: `已提交体验评分：${score} / 5 分${lbl ? `（${lbl}）` : ''}`,
        richBlocks: [{ type: 'rating_scale', min: 1, max: 5, value: score, ...(evt.block?.prompt ? { prompt: evt.block.prompt } : {}), ...(evt.block?.labels ? { labels: evt.block.labels } : {}) }],
        mutateLocalBlock: () => { evt.block.value = score; evt.block.settled = true },
      })
    } else if (evt.action === 'decide') {
      const b = evt.block
      if (b?.type === 'design_comparison') {
        const picked = (b.options || []).find((o) => o?.id === evt.selectedOptionId)
        const replyBody =
          typeof evt.messageText === 'string' && evt.messageText.trim()
            ? evt.messageText.trim()
            : `已确认选定方案：${picked?.label || evt.selectedOptionId}`
        await sendThreadReply(thread, {
          body: replyBody,
          richBlocks: [{ type: 'design_comparison', id: b.id, title: b.title, options: b.options, selectedOptionId: evt.selectedOptionId }],
          mutateLocalBlock: () => {
            b.selectedOptionId = evt.selectedOptionId
            if (Array.isArray(evt.selectedIds)) b.selectedOptionIds = evt.selectedIds
            if (typeof evt.mixNote === 'string' && evt.mixNote.trim()) b.mixNote = evt.mixNote.trim()
            b.settled = true
          },
        })
      } else {
        const ids = Array.isArray(evt.selectedIds) ? evt.selectedIds : []
        const labels = (b?.options || []).filter((o) => ids.includes(o?.id)).map((o) => o.label)
        await sendThreadReply(thread, {
          body: `已确认选择：${labels.join('；') || ids.join(', ')}`,
          richBlocks: [{ type: 'choice_group', id: b?.id || 'choice_reply', mode: b?.mode || 'single', prompt: b?.prompt || '方案决策', options: b?.options || [], selectedIds: ids }],
          mutateLocalBlock: () => { if (b) { b.selectedIds = ids; b.settled = true } },
        })
      }
    } else if (evt.action === 'gate_verdict') {
      const b = evt.block
      const verdict = evt.verdict === 'changes_requested' ? 'changes_requested' : 'accepted'
      const gateTitle = b?.title || b?.prompt || '修复验收'
      const rawItems = Array.isArray(evt.items) ? evt.items : Array.isArray(b?.items) ? b.items : []
      const safeItems = rawItems.length > 0 ? rawItems : [{ id: 'verified', label: gateTitle, checked: verdict === 'accepted' }]
      await sendThreadReply(thread, {
        body: verdict === 'accepted' ? `已验收确认：${b?.title || b?.prompt || '本次修复已解决'}` : `验收反馈：${b?.title || b?.prompt || '当前仍有问题，需继续补充'}`,
        richBlocks: [{ type: 'acceptance_check', id: b?.id || 'acc_reply', title: gateTitle, ...(b?.releaseRef ? { releaseRef: b.releaseRef } : {}), items: safeItems, verdict }],
        ...(verdict === 'accepted' && getUser().isExplicitOperator ? { threadStatus: 'resolved' } : {}),
        mutateLocalBlock: () => { if (b) { b.verdict = verdict; b.settled = true } },
      })
      if (verdict === 'changes_requested') composerInstance?.focus?.()
    }
  }

  async function sendThreadReply(thread, { body = '', richBlocks = [], threadStatus = undefined, mutateLocalBlock = null } = {}) {
    if (!thread?.id || submittingReply) return false
    const cleanBody = String(body || '').trim()
    const blocks = Array.isArray(richBlocks) ? richBlocks : []
    if (!cleanBody && blocks.length === 0) return false

    submittingReply = true
    composerInstance?.update?.({ disabled: true })
    try {
      const isOwnerIter = thread.kind === 'iteration_request' && getUser().isExplicitOperator
      const res = await postPlatformThreadMessage(thread.id, {
        body: cleanBody,
        richBlocks: blocks,
        ...(threadStatus ? { threadStatus } : {}),
        ...(isOwnerIter ? { requestIteration: true } : {}),
      }, { fetchImpl })
      mutateLocalBlock?.()
      if (res?.thread) upsertThreadInList(res.thread)
      if (res?.message) {
        const list = messagesByThread.get(thread.id) || []
        if (!list.some((m) => m && m.id === res.message.id)) messagesByThread.set(thread.id, [...list, res.message])
      }
      composerInstance?.setValue?.('')
      if (openState) { renderLeftPane(); renderRightPane({ scrollToBottom: true }) }
      onShowToast?.(isOwnerIter ? '已通过迭代渠道发送并同步信号总线' : '回复已发送至平台联络单', 'ok')
      return true
    } catch (err) {
      onShowToast?.(err?.message || '发送回复失败，请重试', 'warn')
      return false
    } finally {
      submittingReply = false
      composerInstance?.update?.({ disabled: false })
    }
  }

  function applyComposerTone(tone, thread) {
    if (!composerWrapEl || !composerInstance) return
    const isIter = tone === 'iteration'
    const code = deriveThreadCode(thread)
    const bannerText = isIter ? `直达主控台 · #${code} owner.iteration_request` : `回复平台联络单 #${code}（不会发给当前项目对话）`
    const placeholder = isIter ? '直接下达产品迭代指令（将通过 owner.iteration_request 直达主控台）…' : `回复平台联络单 #${code}，补充细节或验收反馈…`

    composerWrapEl.dataset.tone = tone
    composerWrapEl.classList?.toggle?.('is-tone-feedback', !isIter)
    composerWrapEl.classList?.toggle?.('is-tone-iteration', isIter)

    if (typeof composerInstance.setTone === 'function') {
      composerInstance.setTone(tone, { placeholder, toneBanner: bannerText })
      toneBarEl?.classList?.add?.('hidden')
    } else {
      composerInstance.update?.({ placeholder })
      if (toneBarEl) {
        toneBarEl.classList?.remove?.('hidden')
        const d = getDoc()
        clearEl(toneBarEl)
        toneBarEl.appendChild(h('span', { class: 'v5x-cw-tone-l' }, [
          h('span', { class: 'v5x-cw-tone-dot', 'aria-hidden': 'true' }, [], d),
          h('span', { class: 'v5x-cw-tone-badge', text: `tone="${tone}"` }, [], d),
          h('span', { text: bannerText }, [], d),
        ], d))
      }
    }
  }

  function mountScopedFooterComposer(footEl, thread) {
    const d = getDoc()
    const tone = thread.kind === 'iteration_request' ? 'iteration' : 'feedback'
    if (composerInstance && composerWrapEl && mountedFooterThreadId === thread.id && composerWrapEl.parentNode === footEl) {
      if (mountedFooterTone !== tone) { mountedFooterTone = tone; applyComposerTone(tone, thread) }
      return
    }
    destroyModalComposer()
    clearEl(footEl)
    toneBarEl = h('div', { id: 'v5x-comms-tone-bar', class: 'v5x-cw-tone-bar' }, [], d)
    composerHostEl = h('div', { id: 'v5x-comms-c3-host', class: 'v5x-cw-c3-host' }, [], d)
    composerWrapEl = h('div', { id: 'v5x-comms-c3-wrap', class: `v5x-cw-composer-wrap is-tone-${tone}`, dataset: { tone } }, [toneBarEl, composerHostEl], d)
    footEl.appendChild(composerWrapEl)

    composerInstance = makeComposer({
      mountEl: composerHostEl,
      doc: d,
      onSubmit: (val) => { const active = getActiveThread(); if (active) void sendThreadReply(active, { body: val }) },
      onEscape: () => { close(); return true },
    })
    if (composerInstance?.inputEl) {
      // Prevent duplicate `#v5-c3-input` DOM id collision with the background workroom composer!
      composerInstance.inputEl.id = 'v5x-comms-c3-input'
      composerInstance.inputEl.setAttribute('aria-label', '平台联络回复输入框')
    }
    mountedFooterThreadId = thread.id
    mountedFooterTone = tone
    applyComposerTone(tone, thread)
  }

  function renderMessageEntry(msg, thread, d) {
    const role = msg?.authorRole || 'user'
    const avCls = role === 'platform_agent' ? ' is-platform' : role === 'operator' ? ' is-operator' : role === 'system' ? ' is-system' : ''
    const roleCls = role === 'platform_agent' ? ' is-platform' : role === 'operator' ? ' is-operator' : ''
    const name = msg?.authorName || ({ platform_agent: '序章平台团队', operator: '产品负责人', system: '系统事件' }[role] || '我')
    const avTxt = role === 'platform_agent' ? '工' : role === 'operator' ? 'M' : role === 'system' ? 'SYS' : (name[0] || '我').toUpperCase()

    const mainChildren = [
      h('div', { class: 'v5x-cs-head' }, [
        h('span', { class: 'v5x-cs-who' }, [
          h('span', { class: 'v5x-cs-name', text: name }, [], d),
          h('span', { class: `v5x-cs-role-pill${roleCls}`, text: role }, [], d),
          msg?.signalId ? h('span', { class: 'v5x-cs-role-pill', text: msg.signalId }, [], d) : null,
        ], d),
        h('span', { class: 'v5x-cs-time', text: formatShortTime(msg?.createdAt) }, [], d),
      ], d),
    ]
    if (msg?.body && String(msg.body).trim()) {
      const p = h('p', { class: 'v5x-cs-prose' }, [], d)
      appendInlineMarkdown(p, msg.body, d)
      mainChildren.push(p)
    }
    const richBlocks = Array.isArray(msg?.richBlocks) ? msg.richBlocks : []
    if (richBlocks.length > 0) {
      const wrap = h('div', { class: 'v5x-cs-blocks' }, [], d)
      for (const blk of richBlocks) {
        const node = renderCommsRichBlock(blk, { doc: d, threadStatus: thread.status, onAction: (evt) => void handleBlockAction(evt, thread) })
        if (node) wrap.appendChild(node)
      }
      if (wrap.childNodes?.length > 0) mainChildren.push(wrap)
    }
    return h('article', { class: 'v5x-cs-entry', dataset: { messageId: msg?.id || '' } }, [
      h('span', { class: `v5x-cs-avatar${avCls}`, text: avTxt }, [], d),
      h('div', { class: 'v5x-cs-main' }, mainChildren, d),
    ], d)
  }

  function renderRightPane({ scrollToBottom = false } = {}) {
    const d = getDoc()
    if (!d || !rightPaneEl) return
    if (creatingMode) { renderCreateThreadPane(); return }

    const thr = getActiveThread()
    if (!thr) {
      destroyModalComposer()
      clearEl(rightPaneEl)
      rightPaneEl.appendChild(h('div', { class: 'v5x-cw-empty-pane' }, [
        h('h3', { text: '欢迎使用平台联络中心' }, [], d),
        h('p', { text: '这里集中承接产品反馈、方案共创、修复验收与双向通知，与背景项目对话完全隔离。' }, [], d),
        h('button', { type: 'button', class: 'v5x-ck-btn is-primary', text: '+ 发起第一条联络单', on: { click: () => { creatingMode = 'feedback'; createDraftKind = 'feedback'; renderLeftPane(); renderRightPane() } } }, [], d),
      ], d))
      return
    }

    const isOwner = thr.kind === 'iteration_request'
    const sm = resolveThreadStatusMeta(thr.status, isOwner)
    const msgs = messagesByThread.get(thr.id) || []
    let footEl = rightPaneEl.querySelector?.('#v5x-cw-foot') || null
    const preserveFooter = Boolean(footEl && mountedFooterThreadId === thr.id)
    if (!preserveFooter) {
      destroyModalComposer()
      clearEl(rightPaneEl)
      footEl = h('div', { id: 'v5x-cw-foot', class: 'v5x-cw-foot' }, [], d)
    } else {
      for (const child of [...(rightPaneEl.childNodes || [])]) { if (child !== footEl) rightPaneEl.removeChild(child) }
    }

    const thead = h('div', { class: `v5x-cw-thead${isOwner ? ' is-owner' : ''}` }, [
      h('div', { class: 'v5x-cw-th-r1' }, [
        h('span', { class: 'v5x-cw-th-ids' }, [
          h('span', { class: 'v5x-cw-id-chip', text: `#${deriveThreadCode(thr)} · ${thr.kind}` }, [], d),
          h('span', { class: 'v5x-cw-thr-hash', text: thr.id }, [], d),
        ], d),
        h('span', { class: `v5x-cw-status-pill${sm.tone === 'indigo' ? '' : ` is-${sm.tone}`}`, text: sm.label }, [], d),
      ], d),
      h('h2', { class: 'v5x-cw-th-title', text: thr.title || '平台联络单' }, [], d),
      h('div', { class: 'v5x-cw-th-meta' }, [
        h('span', { text: `${thr.projectId ? `关联项目：${thr.projectId} · ` : ''}消息数 ${msgs.length}` }, [], d),
        msgs.length >= 2 ? h('button', { type: 'button', class: 'v5x-cw-micro-btn', text: '↓ 跳至最新', on: { click: () => { if (streamScrollEl) streamScrollEl.scrollTop = streamScrollEl.scrollHeight || 0 } } }, [], d) : null,
      ], d),
    ], d)

    const timeline = h('div', { id: 'v5x-cs-timeline', class: 'v5x-cs-timeline' }, [], d)
    if (loadingMessages && msgs.length === 0) timeline.appendChild(h('div', { class: 'v5x-cw-empty-list', text: '正在加载消息记录…' }, [], d))
    else if (msgs.length === 0) timeline.appendChild(h('div', { class: 'v5x-cw-empty-list', text: '暂无消息，请在下方输入第一条说明。' }, [], d))
    else for (const m of msgs) timeline.appendChild(renderMessageEntry(m, thr, d))

    streamScrollEl = h('div', { id: 'v5x-cw-stream', class: 'v5x-cw-stream' }, [timeline], d)
    if (preserveFooter) { rightPaneEl.insertBefore(thead, footEl); rightPaneEl.insertBefore(streamScrollEl, footEl) }
    else { rightPaneEl.appendChild(thead); rightPaneEl.appendChild(streamScrollEl); rightPaneEl.appendChild(footEl) }
    mountScopedFooterComposer(footEl, thr)
    if (scrollToBottom && streamScrollEl) streamScrollEl.scrollTop = streamScrollEl.scrollHeight || 0
  }

  async function selectThread(threadId, { markRead = true } = {}) {
    if (!threadId) return null
    creatingMode = null
    activeThreadId = threadId
    loadingMessages = true
    if (openState) { renderLeftPane(); renderRightPane() }
    try {
      const res = await getPlatformThread(threadId, { markRead }, { fetchImpl })
      if (res?.thread) upsertThreadInList(res.thread)
      messagesByThread.set(threadId, Array.isArray(res?.messages) ? res.messages : [])
      return res
    } catch (err) {
      onShowToast?.(err?.message || '加载联络单详情失败', 'warn')
      return null
    } finally {
      loadingMessages = false
      if (openState) { renderLeftPane(); renderRightPane({ scrollToBottom: true }) }
    }
  }

  async function refreshThreads({ reloadActive = false, skipAutoSelect = false } = {}) {
    loadingThreads = true
    loadError = ''
    if (openState) renderLeftPane()
    try {
      const res = await listPlatformThreads({ limit: 50 }, { fetchImpl })
      threads = res.threads
      setUnreadTotal(res.unreadTotal)
      if (!skipAutoSelect && (!activeThreadId || !threads.some((t) => t.id === activeThreadId))) activeThreadId = threads[0]?.id || null
      if (openState) {
        renderLeftPane()
        if (activeThreadId && !creatingMode && (reloadActive || !messagesByThread.has(activeThreadId))) await selectThread(activeThreadId, { markRead: true })
        else renderRightPane()
      }
      return res
    } catch (err) {
      loadError = err?.message || '加载联络单列表失败'
      if (openState) renderLeftPane()
      return { threads: [], unreadTotal }
    } finally {
      loadingThreads = false
    }
  }

  async function open(openOpts = {}) {
    if (openOpts.filter && CHANNEL_FILTERS.some((f) => f.id === openOpts.filter)) channelFilter = openOpts.filter
    if (openOpts.createMode === 'feedback' || (openOpts.createMode === 'iteration' && getUser().isExplicitOperator)) {
      creatingMode = openOpts.createMode
      createDraftKind = openOpts.createMode === 'iteration' ? 'iteration_request' : 'feedback'
    } else if (openOpts.threadId) {
      creatingMode = null
      activeThreadId = openOpts.threadId
    }
    openState = true
    ensureShellMounted()
    renderLeftPane()
    renderRightPane()
    renderLightboxLayer()

    if (openOpts.skipFetch !== true) {
      await refreshThreads({ reloadActive: true, skipAutoSelect: Boolean(openOpts.threadId) })
      if (openOpts.threadId && !messagesByThread.has(openOpts.threadId)) await selectThread(openOpts.threadId, { markRead: true })
    }
    return scrimEl
  }

  function close() {
    if (!openState && !scrimEl) return
    openState = false
    lightboxState = null
    destroyModalComposer()
    getDoc()?.removeEventListener?.('keydown', handleGlobalKeydown)
    scrimEl?.remove?.()
    lightboxHostEl?.remove?.()
    scrimEl = lightboxHostEl = leftFilterEl = leftListEl = leftFootEl = rightPaneEl = streamScrollEl = null
  }

  return {
    open, close, toggle: (o) => (openState ? close() : open(o)), isOpen: () => openState,
    refreshThreads, selectThread, getUnreadTotal: () => unreadTotal, getComposer: () => composerInstance,
    getState: () => ({ open: openState, channelFilter, activeThreadId, creatingMode, threadsCount: threads.length, unreadTotal, lightboxOpen: Boolean(lightboxState) }),
    destroy: () => { close(); threads = []; messagesByThread.clear(); activeThreadId = null },
  }
}
