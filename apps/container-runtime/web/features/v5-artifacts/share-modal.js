// Crisp 360px Misty-Alabaster Solid-Porcelain Artifact Share Modal (`web/features/v5-artifacts/share-modal.js`).
// Implements SPEC.md Pillar 5 & 6.4/6.5:
//   - Solid porcelain only (zero blur filters), pure DOM builders only, 2-click inline confirm for `[撤销]` (zero native dialogs)
//   - Single artifact OR pack share (`live_head` vs `locked_snapshot`, `7天` / `30天` / `长期有效`, allowDownload, passcode)
//   - Session plaintext URL cache for instant re-copy, live `PATCH` mode/download toggles, `DELETE` revoke
//   - Capture-phase `Esc` closes Share Modal BEFORE A3-3 popover AND BEFORE Canvas Fullscreen!

import { clearEl, copyTextToClipboard, formatExpiryRemainingZh, h, resolveDoc, resolveWin } from '../v5-extras/dom-utils.js'
import {
  createArtifactShare,
  listArtifactShares,
  resolveArtifactSubstrateConfig,
  revokeArtifactShare,
  updateArtifactShare,
} from './api-artifacts.js'

function toAbsoluteShareUrl(rawUrl, win) {
  const s = String(rawUrl || '').trim()
  if (!s) return ''
  if (/^https?:\/\//i.test(s)) return s
  const origin = win?.location?.origin
  if (origin && origin !== 'null') {
    return `${origin}${s.startsWith('/') ? s : `/${s}`}`
  }
  return s
}

export function createArtifactShareModalController({
  doc = null,
  win = null,
  fetchImpl = null,
  onSharesChanged = null,
  onShowToast = null,
} = {}) {
  const getDoc = () => resolveDoc(doc)
  const getWin = () => resolveWin(win)

  const sessionUrlCache = new Map() // shareId -> absoluteUrl (session-only, never persisted)
  let scrimEl = null
  let open = false
  let destroyed = false
  let projectId = ''
  let config = resolveArtifactSubstrateConfig(null)
  let target = null // { scope: 'single_artifact', artifact } | { scope: 'pack', packKind, officialCount, totalCount }

  let versionMode = 'live_head'
  let expiresInDays = 30
  let allowDownload = true
  let passcode = ''
  let submitting = false
  let loadingShares = false
  let errorMsg = ''
  let lastCreatedUrl = ''
  let justCopied = false
  let shares = []
  let confirmingRevokeId = ''
  let mutatingShareId = ''
  let escBound = false

  function ensureScrimHost() {
    const d = getDoc()
    if (!d || !d.body) return null
    if (scrimEl && scrimEl.parentNode) return scrimEl
    scrimEl = d.getElementById?.('v5-art-share-scrim')
    if (!scrimEl) {
      scrimEl = h(
        'div',
        {
          id: 'v5-art-share-scrim',
          class: 'v5-art-share-scrim hidden',
          role: 'dialog',
          'aria-modal': 'true',
          'aria-label': '只读分享设置',
          on: {
            click: (e) => {
              if (e.target === scrimEl) close()
            },
          },
        },
        [],
        d,
      )
      d.body.appendChild(scrimEl)
    }
    return scrimEl
  }

  function onDocumentKeyDownCapture(e) {
    if (!open || !e || e.key !== 'Escape') return
    e.preventDefault?.()
    e.stopImmediatePropagation?.()
    close()
  }

  function bindEscapeCapture() {
    const d = getDoc()
    if (escBound || !d || typeof d.addEventListener !== 'function') return
    d.addEventListener('keydown', onDocumentKeyDownCapture, { capture: true })
    escBound = true
  }

  function unbindEscapeCapture() {
    const d = getDoc()
    if (!escBound || !d || typeof d.removeEventListener !== 'function') return
    d.removeEventListener('keydown', onDocumentKeyDownCapture, { capture: true })
    escBound = false
  }

  async function refreshSharesList() {
    if (!projectId || !target) return
    loadingShares = true
    render()
    try {
      const res = await listArtifactShares(
        projectId,
        target.scope === 'single_artifact'
          ? { artifactId: target.artifact?.id || '', scope: 'single_artifact' }
          : { scope: 'pack' },
        { fetchImpl },
      )
      if (destroyed || !open) return
      shares = (res.shares || []).filter((s) => s && s.status !== 'revoked')
    } catch {
      if (destroyed || !open) return
      shares = []
    } finally {
      loadingShares = false
      if (!destroyed && open) render()
    }
  }

  async function handleCreateShare() {
    if (submitting || !projectId || !target) return
    const sp = config.sharePolicy
    const cleanPass = String(passcode || '').trim()
    if (sp.requirePasscode && !cleanPass) {
      errorMsg = '当前空间要求为只读分享设置访问密码（4–8 位）'
      render()
      return
    }
    if (cleanPass && (cleanPass.length < 4 || cleanPass.length > 8)) {
      errorMsg = '访问密码需为 4–8 位字母或数字'
      render()
      return
    }

    submitting = true
    errorMsg = ''
    justCopied = false
    render()
    try {
      const payload = {
        scope: target.scope,
        ...(target.scope === 'single_artifact'
          ? { artifactId: target.artifact.id, title: target.artifact.title }
          : { packKind: target.packKind || config.packPolicy.defaultKind || 'official' }),
        versionMode,
        allowDownload,
        expiresInDays,
        ...(cleanPass ? { passcode: cleanPass } : {}),
      }
      const res = await createArtifactShare(projectId, payload, { fetchImpl })
      if (destroyed) return
      const absUrl = toAbsoluteShareUrl(res.shareUrl, getWin())
      if (res.share?.id && absUrl) {
        sessionUrlCache.set(res.share.id, absUrl)
      }
      lastCreatedUrl = absUrl
      passcode = ''
      const copied = absUrl ? await copyTextToClipboard(absUrl, getWin(), getDoc()) : false
      justCopied = copied
      onShowToast?.(copied ? '已生成并复制只读分享链接' : '已生成只读分享链接', 'ok')
      await refreshSharesList()
      onSharesChanged?.({ projectId, action: 'created', share: res.share })
    } catch (err) {
      errorMsg = err?.message || '生成分享链接失败，请重试'
    } finally {
      submitting = false
      if (!destroyed && open) render()
    }
  }

  async function handleToggleShareMode(share) {
    if (!share?.id || mutatingShareId) return
    const nextMode = share.versionMode === 'live_head' ? 'locked_snapshot' : 'live_head'
    mutatingShareId = share.id
    errorMsg = ''
    render()
    try {
      const res = await updateArtifactShare(
        projectId,
        share.id,
        { versionMode: nextMode },
        { fetchImpl },
      )
      if (res.share) {
        shares = shares.map((s) => (s.id === share.id ? res.share : s))
      }
      onShowToast?.(nextMode === 'locked_snapshot' ? '已切换为锁定快照版本' : '已切换为永指最新 HEAD', 'ok')
      onSharesChanged?.({ projectId, action: 'updated', share: res.share })
    } catch (err) {
      errorMsg = err?.message || '切换版本策略失败'
    } finally {
      mutatingShareId = ''
      if (!destroyed && open) render()
    }
  }

  async function handleToggleShareDownload(share) {
    if (!share?.id || mutatingShareId) return
    const nextAllow = !share.allowDownload
    mutatingShareId = share.id
    errorMsg = ''
    render()
    try {
      const res = await updateArtifactShare(
        projectId,
        share.id,
        { allowDownload: nextAllow },
        { fetchImpl },
      )
      if (res.share) {
        shares = shares.map((s) => (s.id === share.id ? res.share : s))
      }
      onShowToast?.(nextAllow ? '已允许访客下载原件' : '已设为仅在线只读浏览', 'ok')
      onSharesChanged?.({ projectId, action: 'updated', share: res.share })
    } catch (err) {
      errorMsg = err?.message || '更新下载权限失败'
    } finally {
      mutatingShareId = ''
      if (!destroyed && open) render()
    }
  }

  async function handleRevokeShare(share) {
    if (!share?.id || mutatingShareId) return
    mutatingShareId = share.id
    confirmingRevokeId = ''
    errorMsg = ''
    render()
    try {
      await revokeArtifactShare(projectId, share.id, { fetchImpl })
      sessionUrlCache.delete(share.id)
      shares = shares.filter((s) => s.id !== share.id)
      onShowToast?.('已撤销该只读分享链接', 'info')
      onSharesChanged?.({ projectId, action: 'revoked', shareId: share.id })
    } catch (err) {
      errorMsg = err?.message || '撤销链接失败'
    } finally {
      mutatingShareId = ''
      if (!destroyed && open) render()
    }
  }

  function renderActiveShareRow(d, share) {
    const busy = mutatingShareId === share.id
    const isConfirming = confirmingRevokeId === share.id
    const cachedUrl = sessionUrlCache.get(share.id) || ''
    const isHead = share.versionMode === 'live_head'
    const modeLabel = isHead
      ? '永指 HEAD'
      : `锁定快照${share.lockedVersionLabel ? ` ${share.lockedVersionLabel}` : ''}`
    const expiryLabel = share.expiresAt ? formatExpiryRemainingZh(share.expiresAt) : '长期有效'
    const viewsText = Number(share.viewCount || 0) > 0 ? ` · ${share.viewCount} 次访问` : ''
    const passText = share.hasPasscode ? ' · 密码保护' : ''

    const sp = config.sharePolicy
    const canSwitchMode = isHead ? sp.allowLockedSnapshot !== false : sp.allowLiveHead !== false

    const actionButtons = []
    if (cachedUrl) {
      actionButtons.push(
        h(
          'button',
          {
            type: 'button',
            class: 'v5-art-sh-act',
            disabled: busy,
            text: '复制',
            on: {
              click: async () => {
                const ok = await copyTextToClipboard(cachedUrl, getWin(), d)
                onShowToast?.(ok ? '已复制分享链接' : '复制失败，请手动选中复制', ok ? 'ok' : 'warn')
              },
            },
          },
          [],
          d,
        ),
      )
    }
    if (canSwitchMode) {
      actionButtons.push(
        h(
          'button',
          {
            type: 'button',
            class: 'v5-art-sh-act',
            disabled: busy,
            dataset: { action: 'toggle-share-mode', shareId: share.id },
            text: isHead ? '切为锁定快照' : '切为永指 HEAD',
            on: { click: () => void handleToggleShareMode(share) },
          },
          [],
          d,
        ),
      )
    }
    actionButtons.push(
      h(
        'button',
        {
          type: 'button',
          class: 'v5-art-sh-act',
          disabled: busy,
          dataset: { action: 'toggle-share-download', shareId: share.id },
          text: share.allowDownload ? '禁止下载' : '允许下载',
          on: { click: () => void handleToggleShareDownload(share) },
        },
        [],
        d,
      ),
    )

    if (isConfirming) {
      actionButtons.push(
        h(
          'button',
          {
            type: 'button',
            class: 'v5-art-sh-act is-confirm-revoke',
            disabled: busy,
            dataset: { action: 'confirm-revoke-share', shareId: share.id },
            text: '确认撤销',
            on: { click: () => void handleRevokeShare(share) },
          },
          [],
          d,
        ),
        h(
          'button',
          {
            type: 'button',
            class: 'v5-art-sh-act is-muted',
            disabled: busy,
            text: '取消',
            on: {
              click: () => {
                confirmingRevokeId = ''
                render()
              },
            },
          },
          [],
          d,
        ),
      )
    } else {
      actionButtons.push(
        h(
          'button',
          {
            type: 'button',
            class: 'v5-art-sh-act is-revoke',
            disabled: busy,
            dataset: { action: 'revoke-share', shareId: share.id },
            text: '撤销',
            on: {
              click: () => {
                confirmingRevokeId = share.id
                render()
              },
            },
          },
          [],
          d,
        ),
      )
    }

    return h(
      'div',
      { class: 'v5-art-sh-row', dataset: { shareId: share.id } },
      [
        h(
          'div',
          { class: 'v5-art-sh-row-top' },
          [
            h('span', { class: 'v5-art-sh-prefix mono', text: `/share/${share.tokenPrefix || '…'}…` }, [], d),
            h('span', { class: `v5-art-sh-pill${isHead ? ' is-head' : ' is-locked'}`, text: modeLabel }, [], d),
          ],
          d,
        ),
        h(
          'div',
          { class: 'v5-art-sh-row-meta', text: `${expiryLabel}${share.allowDownload ? ' · 允许下载' : ' · 仅浏览'}${passText}${viewsText}` },
          [],
          d,
        ),
        h('div', { class: 'v5-art-sh-row-acts' }, actionButtons, d),
      ],
      d,
    )
  }

  function render() {
    const d = getDoc()
    const host = ensureScrimHost()
    if (!d || !host) return
    clearEl(host)
    if (!open || !target) {
      host.classList.add('hidden')
      return
    }
    host.classList.remove('hidden')

    const sp = config.sharePolicy
    const isPack = target.scope === 'pack'
    const art = isPack ? null : target.artifact
    const targetName = isPack
      ? `整套正式正件（${Math.max(0, Number(target.officialCount || 0))} 份）`
      : art?.title || '只读制品'
    const verText = isPack
      ? '当前正件集'
      : art?.versionLabel || (art?.effectiveVersionNum ? `v${art.effectiveVersionNum}` : '当前版本')

    const expiryOptions = [
      { value: 7, label: '7 天' },
      { value: 30, label: '30 天' },
      ...(sp.allowNeverExpire !== false ? [{ value: null, label: '长期有效' }] : []),
    ]

    const modal = h(
      'div',
      {
        class: 'v5-art-share-modal',
        on: { click: (e) => e.stopPropagation?.() },
      },
      [
        h(
          'div',
          { class: 'v5-art-sh-head' },
          [
            h(
              'div',
              { class: 'v5-art-sh-head-l' },
              [
                h('span', { class: 'v5-art-sh-title', text: '只读分享设置' }, [], d),
                h('span', { class: 'v5-art-sh-target', text: targetName, title: targetName }, [], d),
              ],
              d,
            ),
            h(
              'button',
              {
                type: 'button',
                class: 'v5-a3-close',
                'aria-label': '关闭分享设置',
                text: '×',
                on: { click: close },
              },
              [],
              d,
            ),
          ],
          d,
        ),
        h(
          'div',
          { class: 'v5-art-sh-body' },
          [
            h(
              'div',
              {
                class: 'v5-art-sh-shield',
                text: '✓ 隔离保障：访客仅可见所选只读制品，严格隔离工程过程文件与对话记录。',
              },
              [],
              d,
            ),
            h(
              'div',
              { class: 'v5-art-sh-field' },
              [
                h(
                  'div',
                  { class: 'v5-art-sh-lbl' },
                  [
                    h('span', { text: '版本指向策略' }, [], d),
                    h(
                      'span',
                      { class: 'v5-art-sh-sub-mono', text: versionMode === 'live_head' ? '动态同步' : '静态快照' },
                      [],
                      d,
                    ),
                  ],
                  d,
                ),
                h(
                  'div',
                  { class: 'v5-art-sh-seg cols-2', role: 'group', 'aria-label': '版本指向策略' },
                  [
                    h(
                      'button',
                      {
                        type: 'button',
                        class: `v5-art-sh-seg-btn${versionMode === 'live_head' ? ' is-active' : ''}`,
                        disabled: sp.allowLiveHead === false,
                        dataset: { versionMode: 'live_head' },
                        text: '永指最新 HEAD',
                        on: {
                          click: () => {
                            versionMode = 'live_head'
                            justCopied = false
                            render()
                          },
                        },
                      },
                      [],
                      d,
                    ),
                    h(
                      'button',
                      {
                        type: 'button',
                        class: `v5-art-sh-seg-btn${versionMode === 'locked_snapshot' ? ' is-active' : ''}`,
                        disabled: sp.allowLockedSnapshot === false,
                        dataset: { versionMode: 'locked_snapshot' },
                        text: `锁定当前 ${verText}`,
                        on: {
                          click: () => {
                            versionMode = 'locked_snapshot'
                            justCopied = false
                            render()
                          },
                        },
                      },
                      [],
                      d,
                    ),
                  ],
                  d,
                ),
              ],
              d,
            ),
            h(
              'div',
              { class: 'v5-art-sh-field' },
              [
                h('div', { class: 'v5-art-sh-lbl' }, [h('span', { text: '链接有效期' }, [], d)], d),
                h(
                  'div',
                  {
                    class: `v5-art-sh-seg cols-${expiryOptions.length}`,
                    role: 'group',
                    'aria-label': '链接有效期',
                  },
                  expiryOptions.map((opt) =>
                    h(
                      'button',
                      {
                        type: 'button',
                        class: `v5-art-sh-seg-btn${expiresInDays === opt.value ? ' is-active' : ''}`,
                        dataset: { expiryDays: opt.value === null ? 'forever' : String(opt.value) },
                        text: opt.label,
                        on: {
                          click: () => {
                            expiresInDays = opt.value
                            justCopied = false
                            render()
                          },
                        },
                      },
                      [],
                      d,
                    ),
                  ),
                  d,
                ),
              ],
              d,
            ),
            h(
              'label',
              { class: 'v5-art-sh-check' },
              [
                h(
                  'input',
                  {
                    type: 'checkbox',
                    id: 'v5-art-sh-allow-dl',
                    checked: allowDownload,
                    on: {
                      change: (e) => {
                        allowDownload = Boolean(e.target?.checked)
                      },
                    },
                  },
                  [],
                  d,
                ),
                h('span', { text: isPack ? '允许访客一键下载整套 .zip 与原件' : '允许访客下载原件' }, [], d),
              ],
              d,
            ),
            h(
              'div',
              { class: 'v5-art-sh-field' },
              [
                h(
                  'div',
                  { class: 'v5-art-sh-lbl' },
                  [
                    h('label', { for: 'v5-art-sh-passcode', text: '访问密码' }, [], d),
                    h('span', { class: 'v5-art-sh-opt', text: sp.requirePasscode ? '必填（4–8 位）' : '可选（4–8 位）' }, [], d),
                  ],
                  d,
                ),
                h(
                  'input',
                  {
                    id: 'v5-art-sh-passcode',
                    type: 'text',
                    class: 'v5-art-sh-input',
                    maxlength: '8',
                    value: passcode,
                    placeholder: sp.requirePasscode ? '请设置 4–8 位访问密码' : '留空则无需密码即可只读查看',
                    on: {
                      input: (e) => {
                        passcode = String(e.target?.value ?? '')
                        if (errorMsg) {
                          errorMsg = ''
                          const errNode = modal.querySelector?.('.v5-art-sh-err')
                          if (errNode) errNode.remove?.()
                        }
                      },
                    },
                  },
                  [],
                  d,
                ),
              ],
              d,
            ),
            errorMsg ? h('p', { class: 'v5-art-sh-err', role: 'alert', text: errorMsg }, [], d) : null,
            lastCreatedUrl
              ? h('div', { class: 'v5-art-sh-url-box', text: lastCreatedUrl, title: lastCreatedUrl }, [], d)
              : null,
            h(
              'button',
              {
                id: 'v5-art-sh-create-btn',
                type: 'button',
                class: `v5-art-sh-submit${justCopied ? ' is-ok' : ''}`,
                disabled: submitting,
                text: submitting ? '正在生成链接…' : justCopied ? '✓ 已生成并复制只读链接' : '生成并复制只读链接',
                on: { click: () => void handleCreateShare() },
              },
              [],
              d,
            ),
          ],
          d,
        ),
        h(
          'div',
          { class: 'v5-art-sh-active' },
          [
            h(
              'div',
              { class: 'v5-art-sh-active-head' },
              [
                h('span', { text: '已生效链接' }, [], d),
                h('span', { class: 'v5-art-sh-sub-mono', text: `${shares.length} 条` }, [], d),
              ],
              d,
            ),
            loadingShares
              ? h('div', { class: 'v5-art-sh-empty', text: '正在加载已生效链接…' }, [], d)
              : shares.length === 0
                ? h('div', { class: 'v5-art-sh-empty', text: '暂无已生效的只读链接' }, [], d)
                : h('div', { class: 'v5-art-sh-list' }, shares.map((s) => renderActiveShareRow(d, s)), d),
          ],
          d,
        ),
        h(
          'div',
          {
            class: 'v5-art-sh-foot',
            text: '访客免登录即可在浏览器高精度阅读文档或交互体验 HTML 设计稿。',
          },
          [],
          d,
        ),
      ],
      d,
    )

    host.appendChild(modal)
  }

  function openModal({ projectId: pid, config: cfg = null, target: nextTarget }) {
    if (!pid || !nextTarget) return
    projectId = String(pid)
    config = resolveArtifactSubstrateConfig(cfg)
    target = nextTarget
    const sp = config.sharePolicy
    versionMode =
      sp.defaultVersionMode === 'locked_snapshot' && sp.allowLockedSnapshot !== false
        ? 'locked_snapshot'
        : sp.allowLiveHead !== false
          ? 'live_head'
          : 'locked_snapshot'
    expiresInDays = sp.defaultExpiresDays !== undefined ? sp.defaultExpiresDays : 30
    allowDownload = sp.defaultAllowDownload !== false
    passcode = ''
    errorMsg = ''
    lastCreatedUrl = ''
    justCopied = false
    confirmingRevokeId = ''
    mutatingShareId = ''
    shares = []
    open = true
    bindEscapeCapture()
    render()
    void refreshSharesList()
  }

  function close() {
    if (!open) return
    open = false
    confirmingRevokeId = ''
    render()
  }

  function destroy() {
    destroyed = true
    open = false
    unbindEscapeCapture()
    if (scrimEl) {
      clearEl(scrimEl)
      scrimEl.remove?.()
      scrimEl = null
    }
  }

  // Register capture-phase Esc listener upfront so it precedes later-bound listeners (A3-3 popover & canvas fullscreen)
  bindEscapeCapture()

  return {
    open: openModal,
    close,
    destroy,
    isOpen: () => open,
    getShares: () => shares,
    getSessionUrlCache: () => sessionUrlCache,
  }
}
