// #4A Pure Porcelain 312px Read-Only Share Micro-Popover (Addendum D · memshare-02).
// Anchored to quiet Topbar `分享` button inside Engineering Repos (hidden in Personal Space / Empty Workspace).
// Wired 100% to real POST/GET/DELETE /api/projects/:id/shares*.
// Zero blur filters, zero native dialogs, pure DOM builders only.

import {
  createProjectShare,
  listProjectShares,
  revokeProjectShare,
} from './api-extras.js'
import {
  clearEl,
  copyTextToClipboard,
  createCopySvg,
  createShareLinkSvg,
  formatExpiryRemainingZh,
  h,
  resolveDoc,
  resolveWin,
} from './dom-utils.js'

const EXPIRY_OPTIONS = [
  { key: '24h', label: '24 小时', hours: 24 },
  { key: '7d', label: '7 天', hours: 168 },
  { key: '30d', label: '30 天', hours: 720 },
]

export function createSharePopoverController({
  getProjectContext = () => ({ projectId: null, fileId: null, fileTitle: '', inRepo: false }),
  doc = null,
  win = null,
  fetchImpl = null,
  onShowToast = null,
} = {}) {
  let anchorHostEl = null
  let isOpen = false
  let scope = 'doc' // 'doc' | 'readme'
  let includeMarginNotes = true
  let expiryKey = '7d'
  let passcode = ''
  let copiedFeedback = false
  let copiedTimer = null
  let submitting = false
  let loadingShares = false
  let errorText = ''
  let shares = []
  let loadedProjectId = null
  let lastRenderSig = ''
  // Raw share URL is returned ONCE on creation; cache per-session by shareId for instant re-copy
  const sessionUrlByShareId = new Map()
  let bound = false

  const getDoc = () => resolveDoc(doc)
  const getWin = () => resolveWin(win)

  function resolveAbsoluteShareUrl(relativeUrl) {
    const raw = String(relativeUrl || '')
    if (!raw) return ''
    if (/^https?:\/\//i.test(raw)) return raw
    const w = getWin()
    const origin = w?.location?.origin && w.location.origin !== 'null' ? w.location.origin : ''
    return origin ? `${origin}${raw.startsWith('/') ? raw : `/${raw}`}` : raw
  }

  function close() {
    if (!isOpen) return
    isOpen = false
    errorText = ''
    render()
  }

  function handleDocClick(e) {
    if (!isOpen || !anchorHostEl) return
    if (anchorHostEl.contains?.(e.target)) return
    close()
  }

  function handleDocKeydown(e) {
    if (e.key === 'Escape' && isOpen) {
      e.preventDefault?.()
      close()
    }
  }

  function bindGlobalListeners() {
    if (bound) return
    const d = getDoc()
    if (!d?.addEventListener) return
    d.addEventListener('click', handleDocClick)
    d.addEventListener('keydown', handleDocKeydown)
    bound = true
  }

  function unbindGlobalListeners() {
    if (!bound) return
    const d = getDoc()
    d?.removeEventListener?.('click', handleDocClick)
    d?.removeEventListener?.('keydown', handleDocKeydown)
    bound = false
  }

  async function loadShares(forceProjectId = null) {
    const ctx = getProjectContext() || {}
    const projectId = forceProjectId || ctx.projectId
    if (!projectId) {
      shares = []
      loadedProjectId = null
      render()
      return shares
    }
    loadingShares = true
    errorText = ''
    render()
    try {
      const res = await listProjectShares(projectId, { fetchImpl })
      loadedProjectId = projectId
      shares = (Array.isArray(res.shares) ? res.shares : []).filter((s) => s && s.status === 'active')
    } catch (err) {
      errorText = err?.message || '读取分享链接失败'
    } finally {
      loadingShares = false
      render()
    }
    return shares
  }

  async function toggleOpen() {
    const ctx = getProjectContext() || {}
    if (!ctx.inRepo || !ctx.projectId) return
    isOpen = !isOpen
    errorText = ''
    render()
    if (isOpen) {
      await loadShares(ctx.projectId)
    }
  }

  async function handleCreateAndCopy() {
    if (submitting) return
    const ctx = getProjectContext() || {}
    if (!ctx.projectId) {
      errorText = '请先打开一个工程仓库'
      render()
      return
    }
    const cleanPass = passcode.trim()
    if (cleanPass.length > 0 && (cleanPass.length < 4 || cleanPass.length > 8)) {
      errorText = '访问密码需为 4 至 8 位字符，或留空公开浏览'
      render()
      return
    }

    const expObj = EXPIRY_OPTIONS.find((x) => x.key === expiryKey) || EXPIRY_OPTIONS[1]
    submitting = true
    errorText = ''
    render()
    try {
      const created = await createProjectShare(
        ctx.projectId,
        {
          scope,
          fileId: scope === 'doc' ? ctx.fileId || undefined : undefined,
          title:
            scope === 'doc'
              ? ctx.fileTitle || undefined
              : ctx.projectTitle
                ? `${ctx.projectTitle} · 项目简报`
                : 'README.md · 项目简报',
          includeMarginNotes: scope === 'doc' ? includeMarginNotes : false,
          expiresInHours: expObj.hours,
          passcode: cleanPass || undefined,
        },
        { fetchImpl },
      )
      const fullUrl = resolveAbsoluteShareUrl(created.shareUrl)
      if (created.share?.id && fullUrl) {
        sessionUrlByShareId.set(created.share.id, fullUrl)
      }
      if (created.share) {
        shares = [created.share, ...shares.filter((s) => s.id !== created.share.id)]
      }
      await copyTextToClipboard(fullUrl, getWin(), getDoc())
      copiedFeedback = true
      if (copiedTimer) clearTimeout(copiedTimer)
      copiedTimer = setTimeout(() => {
        copiedFeedback = false
        render()
      }, 1800)
      onShowToast?.('已复制只读分享链接', 'ok')
    } catch (err) {
      errorText = err?.message || '生成分享链接失败，请重试'
    } finally {
      submitting = false
      render()
    }
  }

  async function handleCopyExisting(shareItem) {
    const cachedUrl = sessionUrlByShareId.get(shareItem.id)
    if (cachedUrl) {
      await copyTextToClipboard(cachedUrl, getWin(), getDoc())
      onShowToast?.(`已复制「${shareItem.title}」的只读链接`, 'ok')
    } else {
      onShowToast?.('为保障安全，历史链接地址仅创建时展示一次；可点击上方按钮重新生成', 'info')
    }
  }

  async function handleRevoke(shareItem) {
    const ctx = getProjectContext() || {}
    const projectId = ctx.projectId || loadedProjectId
    if (!projectId || !shareItem?.id) return
    errorText = ''
    try {
      await revokeProjectShare(projectId, shareItem.id, { fetchImpl })
      shares = shares.filter((s) => s.id !== shareItem.id)
      sessionUrlByShareId.delete(shareItem.id)
      onShowToast?.(`已撤销「${shareItem.title}」的分享链接`, 'ok')
      render()
    } catch (err) {
      errorText = err?.message || '撤销链接失败，请重试'
      render()
    }
  }

  function renderPopoverDialog(d) {
    const activeShares = shares.filter((s) => s && s.status === 'active')

    const scopeSeg = h('div', { class: 'v5x-sp-seg cols-2', id: 'v5x-sp-scope-seg' }, [
      h('button', {
        type: 'button',
        class: `v5x-sp-seg-btn${scope === 'doc' ? ' is-active' : ''}`,
        dataset: { spScope: 'doc' },
        text: '当前文档',
        on: {
          click: () => {
            scope = 'doc'
            render()
          },
        },
      }, [], d),
      h('button', {
        type: 'button',
        class: `v5x-sp-seg-btn${scope === 'readme' ? ' is-active' : ''}`,
        dataset: { spScope: 'readme' },
        text: '项目简报',
        on: {
          click: () => {
            scope = 'readme'
            render()
          },
        },
      }, [], d),
    ], d)

    const notesRow = h('label', {
      id: 'v5x-sp-notes-row',
      class: `v5x-sp-check-row${scope === 'doc' ? '' : ' is-hidden'}`,
    }, [
      h('input', {
        id: 'v5x-sp-inc-notes',
        type: 'checkbox',
        checked: includeMarginNotes,
        on: {
          change: (e) => {
            includeMarginNotes = Boolean(e.target?.checked)
          },
        },
      }, [], d),
      h('span', { text: '包含页边溯源批注（Margin Notes）' }, [], d),
    ], d)

    const expSeg = h(
      'div',
      { class: 'v5x-sp-seg cols-3', id: 'v5x-sp-exp-seg' },
      EXPIRY_OPTIONS.map((opt) =>
        h('button', {
          type: 'button',
          class: `v5x-sp-seg-btn${expiryKey === opt.key ? ' is-active' : ''}`,
          dataset: { spExp: opt.key },
          text: opt.label,
          on: {
            click: () => {
              expiryKey = opt.key
              render()
            },
          },
        }, [], d),
      ),
      d,
    )

    const passInput = h('input', {
      id: 'v5x-sp-pass-input',
      class: 'v5x-sp-pass-input',
      type: 'text',
      maxlength: '8',
      value: passcode,
      placeholder: '留空即公开只读浏览',
      'aria-label': '访问密码（可选，4至8位）',
      on: {
        input: (e) => {
          passcode = String(e.target?.value ?? '')
          if (errorText) {
            errorText = ''
          }
        },
      },
    }, [], d)

    const copyBtn = h('button', {
      id: 'v5x-btn-sp-copy',
      type: 'button',
      class: `v5x-sp-copy-btn${copiedFeedback ? ' is-copied' : ''}`,
      disabled: submitting,
      on: { click: () => void handleCreateAndCopy() },
    }, [
      copiedFeedback ? null : createCopySvg('v5x-ico-copy', d),
      h('span', {
        id: 'v5x-sp-copy-label',
        text: submitting
          ? '正在生成只读链接…'
          : copiedFeedback
            ? '✓ 已复制只读链接'
            : '复制只读链接',
      }, [], d),
    ], d)

    const formChildren = [
      h('div', { class: 'v5x-sp-field' }, [
        h('div', { class: 'v5x-sp-label-row' }, [h('span', { class: 'v5x-sp-label', text: '分享范围' }, [], d)], d),
        scopeSeg,
        notesRow,
      ], d),
      h('div', { class: 'v5x-sp-field' }, [
        h('div', { class: 'v5x-sp-label-row' }, [h('span', { class: 'v5x-sp-label', text: '有效期' }, [], d)], d),
        expSeg,
      ], d),
      h('div', { class: 'v5x-sp-field' }, [
        h('div', { class: 'v5x-sp-label-row' }, [
          h('span', { class: 'v5x-sp-label', text: '访问密码' }, [], d),
          h('span', { class: 'v5x-sp-opt-hint', text: '可选 · 4–8 位' }, [], d),
        ], d),
        passInput,
      ], d),
      errorText ? h('p', { id: 'v5x-sp-error', class: 'v5x-sp-error', role: 'alert', text: errorText }, [], d) : null,
      copyBtn,
    ]

    const listNodes = loadingShares
      ? [h('div', { class: 'v5x-sp-empty', text: '正在加载已生效链接…' }, [], d)]
      : activeShares.length === 0
        ? [h('div', { class: 'v5x-sp-empty', text: '暂无生效中的只读链接' }, [], d)]
        : activeShares.map((item) => {
            const nameChildren = [
              h('span', { class: 'v5x-sp-link-name-t', text: item.title || '只读分享文档' }, [], d),
            ]
            if (item.hasPasscode) {
              nameChildren.push(h('span', { class: 'v5x-sp-lock-tag', text: '密码' }, [], d))
            }
            const expTxt = formatExpiryRemainingZh(item.expiresAt)
            const viewsTxt = `已浏览 ${Number(item.viewCount || 0)} 次`
            return h('div', { class: 'v5x-sp-link-row', dataset: { shareId: item.id } }, [
              h('div', { class: 'v5x-sp-link-info' }, [
                h('div', { class: 'v5x-sp-link-name' }, nameChildren, d),
                h('div', { class: 'v5x-sp-link-meta', text: `${expTxt} · ${viewsTxt}` }, [], d),
              ], d),
              h('div', { class: 'v5x-sp-link-acts' }, [
                h('button', {
                  type: 'button',
                  class: 'v5x-sp-act',
                  dataset: { copyShare: item.id },
                  text: '复制',
                  on: { click: () => void handleCopyExisting(item) },
                }, [], d),
                h('button', {
                  type: 'button',
                  class: 'v5x-sp-act is-revoke',
                  dataset: { revokeShare: item.id },
                  text: '撤销',
                  on: { click: () => void handleRevoke(item) },
                }, [], d),
              ], d),
            ], d)
          })

    return h('div', {
      id: 'v5x-share-popover',
      class: 'v5x-share-popover',
      role: 'dialog',
      'aria-label': '创建只读分享链接',
      on: { click: (e) => e.stopPropagation?.() },
    }, [
      h('div', { class: 'v5x-sp-head' }, [
        h('span', { class: 'v5x-sp-title', text: '只读分享链接' }, [], d),
        h('span', { class: 'v5x-sp-tag', text: '免登录只读' }, [], d),
      ], d),
      h('div', { class: 'v5x-sp-form' }, formChildren, d),
      h('div', { class: 'v5x-sp-active-sec' }, [
        h('div', { class: 'v5x-sp-active-head' }, [
          h('span', { text: '已生效链接' }, [], d),
          h('span', { id: 'v5x-sp-active-cnt', class: 'v5x-mono', text: `${activeShares.length} 条` }, [], d),
        ], d),
        h('div', { id: 'v5x-sp-link-list', class: 'v5x-sp-link-list' }, listNodes, d),
      ], d),
      h('div', { class: 'v5x-sp-foot', text: '仅开放所选文件只读视图，绝不暴露对话与草稿工作区。' }, [], d),
    ], d)
  }

  function render(targetAnchorEl = anchorHostEl) {
    const d = getDoc()
    if (!d || !targetAnchorEl) return null
    const hostChanged = anchorHostEl !== targetAnchorEl
    anchorHostEl = targetAnchorEl
    bindGlobalListeners()

    const ctx = getProjectContext() || {}
    const visible = Boolean(ctx.inRepo && ctx.projectId)
    if (!visible) {
      isOpen = false
      const hideSig = 'hidden'
      if (!hostChanged && lastRenderSig === hideSig && anchorHostEl.classList?.contains?.('is-hidden') && (!anchorHostEl.childNodes || anchorHostEl.childNodes.length === 0)) {
        return null
      }
      lastRenderSig = hideSig
      clearEl(anchorHostEl)
      anchorHostEl.classList?.add?.('is-hidden')
      return null
    }

    const closedSig = `closed|${ctx.projectId}`
    if (
      !hostChanged &&
      !isOpen &&
      lastRenderSig === closedSig &&
      !anchorHostEl.classList?.contains?.('is-hidden') &&
      anchorHostEl.querySelector?.('#v5x-btn-share-trigger')
    ) {
      return anchorHostEl
    }

    lastRenderSig = isOpen ? `open|${ctx.projectId}|${scope}|${expiryKey}|${submitting ? 1 : 0}|${loadingShares ? 1 : 0}|${copiedFeedback ? 1 : 0}|${shares.length}|${errorText}` : closedSig
    clearEl(anchorHostEl)
    anchorHostEl.classList?.remove?.('is-hidden')
    const triggerBtn = h('button', {
      id: 'v5x-btn-share-trigger',
      type: 'button',
      class: `v5x-whisper-top-btn${isOpen ? ' is-open' : ''}`,
      'aria-label': '只读分享',
      'aria-expanded': String(isOpen),
      on: {
        click: (e) => {
          e.stopPropagation?.()
          void toggleOpen()
        },
      },
    }, [
      createShareLinkSvg('v5x-ico-share', d),
      h('span', { text: '分享' }, [], d),
    ], d)

    anchorHostEl.appendChild(triggerBtn)
    if (isOpen) {
      anchorHostEl.appendChild(renderPopoverDialog(d))
    }
    return anchorHostEl
  }

  return {
    render,
    open: async () => {
      const ctx = getProjectContext() || {}
      if (!ctx.inRepo || !ctx.projectId) return
      isOpen = true
      render()
      await loadShares(ctx.projectId)
    },
    close,
    toggleOpen,
    loadShares,
    isOpen: () => isOpen,
    getShares: () => [...shares],
    destroy: () => {
      if (copiedTimer) clearTimeout(copiedTimer)
      unbindGlobalListeners()
    },
  }
}
