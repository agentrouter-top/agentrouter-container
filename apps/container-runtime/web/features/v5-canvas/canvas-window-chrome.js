// Standalone URL builders (repo / personal / external_ref), file accessors, fullscreen chrome & banners.

import { el, findBestMatchingFile } from './dom-utils.js'

export function dispatchSafeWindowEvent(eventName, detail) {
  if (typeof window === 'undefined' || typeof window.dispatchEvent !== 'function') return false
  try {
    const evt = typeof CustomEvent === 'function' ? new CustomEvent(eventName, { detail }) : { type: eventName, detail }
    return window.dispatchEvent(evt)
  } catch {
    return false
  }
}

export function getSafeOrigin() {
  if (typeof window === 'undefined' || !window.location) return ''
  const origin = String(window.location.origin || '')
  return origin && origin !== 'null' ? origin : ''
}

export function parseStandaloneParams() {
  if (typeof window === 'undefined' || !window.location || typeof window.location.search !== 'string') {
    return { active: false, fileId: '', space: 'repo', projectId: '', refId: '' }
  }
  try {
    const sp = new URLSearchParams(window.location.search)
    const rawSpace = String(sp.get('space') || '').trim()
    const space = rawSpace === 'external_ref' ? 'external_ref' : rawSpace === 'personal' ? 'personal' : 'repo'
    return {
      active: sp.get('standalone') === 'preview',
      fileId: String(sp.get('file') || '').trim(),
      space,
      projectId: String(sp.get('project') || '').trim(),
      refId: String(sp.get('ref') || '').trim(),
    }
  } catch {
    return { active: false, fileId: '', space: 'repo', projectId: '', refId: '' }
  }
}

export function buildFileAccessors(apiClient, file, space = 'repo', projectId = null) {
  const isExternalRef = space === 'external_ref' || Boolean(file?.isExternalRef)
  const callOpt = (signal) => (signal ? { signal } : undefined)
  if (isExternalRef) {
    const refId = file?.refId || file?.externalRef?.id || ''
    const childId = file?.sourceFileId || file?.id || null
    return {
      fetchBuffer: (signal = null) => apiClient.fetchExternalRefArrayBuffer(projectId, refId, childId, callOpt(signal)),
      fetchPreviewPdfBuffer: null,
      fetchText: (signal = null) => apiClient.fetchExternalRefText(projectId, refId, childId, callOpt(signal)),
      downloadUrl: typeof apiClient.buildExternalRefDownloadUrl === 'function' ? apiClient.buildExternalRefDownloadUrl(projectId, refId, childId) : '',
      spaceLabel: '外部引用 · 只读',
    }
  }
  const isPersonal = space === 'personal' || file?.spaceScope === 'shared_customer' || file?.scope === 'shared_customer'
  const previewFn = isPersonal ? apiClient.fetchPersonalSpacePreviewPdfArrayBuffer : apiClient.fetchFilePreviewPdfArrayBuffer
  return {
    fetchBuffer: (signal = null) => {
      const o = callOpt(signal)
      return isPersonal
        ? (o ? apiClient.fetchPersonalSpaceFileArrayBuffer(file.id, o) : apiClient.fetchPersonalSpaceFileArrayBuffer(file.id))
        : (o ? apiClient.fetchFileArrayBuffer(projectId, file.id, o) : apiClient.fetchFileArrayBuffer(projectId, file.id))
    },
    fetchPreviewPdfBuffer: typeof previewFn === 'function'
      ? (signal = null) => {
          const o = callOpt(signal)
          return isPersonal
            ? (o ? previewFn(file.id, o) : previewFn(file.id))
            : (o ? previewFn(projectId, file.id, o) : previewFn(projectId, file.id))
        }
      : null,
    fetchText: (signal = null) => {
      const o = callOpt(signal)
      return isPersonal
        ? (o ? apiClient.fetchPersonalSpaceFileText(file.id, o) : apiClient.fetchPersonalSpaceFileText(file.id))
        : (o ? apiClient.fetchFileText(projectId, file.id, o) : apiClient.fetchFileText(projectId, file.id))
    },
    downloadUrl: isPersonal
      ? apiClient.buildPersonalSpaceContentUrl(file.id, { download: true })
      : apiClient.buildFileDownloadUrl(projectId, file.id),
    spaceLabel: isPersonal ? '个人空间' : (file?.area === 'deliverables' ? '交付成稿' : '工程仓库'),
  }
}

export function buildNewTabPreviewUrl({ space, projectId, activeFile, activeView, repoFiles }) {
  const origin = getSafeOrigin()
  const isExternalRef = space === 'external_ref' || Boolean(activeFile?.isExternalRef)
  if (isExternalRef) {
    const refId = String(activeFile?.refId || activeFile?.externalRef?.id || '').trim()
    const sourceFileId = String(activeFile?.sourceFileId || activeFile?.id || '').trim()
    if (projectId && refId) {
      const filePart = sourceFileId ? `&file=${encodeURIComponent(sourceFileId)}` : ''
      return `${origin}/?project=${encodeURIComponent(projectId)}&space=external_ref&ref=${encodeURIComponent(refId)}${filePart}&standalone=preview`
    }
    return projectId ? `${origin}/?project=${encodeURIComponent(projectId)}&standalone=preview` : ''
  }
  const isPersonal = space === 'personal' || activeFile?.spaceScope === 'shared_customer' || activeFile?.scope === 'shared_customer'
  const fid = activeFile?.id || (activeView === 'brief' ? findBestMatchingFile(repoFiles, { basename: 'README.md' })?.id || '' : '')
  if (isPersonal && fid) {
    return projectId
      ? `${origin}/?project=${encodeURIComponent(projectId)}&space=personal&file=${encodeURIComponent(fid)}&standalone=preview`
      : `${origin}/?view=workroom&space=personal&file=${encodeURIComponent(fid)}&standalone=preview`
  }
  if (projectId && fid) return `${origin}/?project=${encodeURIComponent(projectId)}&file=${encodeURIComponent(fid)}&standalone=preview`
  return projectId ? `${origin}/?project=${encodeURIComponent(projectId)}&standalone=preview` : ''
}

export function buildReturnWorkroomUrl(projectId, fallbackProjectId = '') {
  const origin = getSafeOrigin()
  const pid = projectId || fallbackProjectId
  return pid ? `${origin}/?project=${encodeURIComponent(pid)}` : `${origin}/?view=workroom`
}

export function syncCanvasFullscreenDom({ rootEl, scopeEl, isFullscreen, isStandaloneMode }) {
  rootEl?.classList?.toggle?.('is-canvas-fullscreen', isFullscreen)
  if (isStandaloneMode && isFullscreen) rootEl?.classList?.remove?.('hidden')
  if (typeof document !== 'undefined' && document.body?.classList) {
    document.body.classList.toggle('v5-canvas-fullscreen-mode', isFullscreen)
    document.body.classList.toggle('v5-canvas-standalone-mode', isStandaloneMode)
  }
  const fsBtn = scopeEl?.querySelector?.('[data-canvas-action="toggle-fullscreen"]')
  if (fsBtn) {
    fsBtn.classList.toggle('is-active', isFullscreen)
    fsBtn.setAttribute('aria-pressed', isFullscreen ? 'true' : 'false')
    fsBtn.title = isFullscreen ? '退出全屏 (Esc)' : '全屏展开'
    fsBtn.replaceChildren(
      isFullscreen ? el('span', { text: '✕ 退出' }) : el('span', { text: '⛶ 全屏' }),
      el('span', { className: 'v5-btn-ext', text: isFullscreen ? '全屏' : '展开' }),
    )
  }
}

export function mountCanvasWindowActions({
  scope,
  rootEl,
  isFullscreen,
  isStandaloneMode,
  onToggleFullscreen,
  newTabUrl,
  returnUrl,
  fallbackTitle,
  activeView,
}) {
  if (!scope) return
  for (const stale of scope.querySelectorAll?.('.v5-canvas-window-actions') || []) stale.remove?.()

  const actionNodes = []
  if (isStandaloneMode) {
    actionNodes.push(el('a', {
      className: 'v5-canvas-action-btn v5-canvas-return-btn',
      href: returnUrl,
      text: '← 返回完整工作台',
      title: '返回完整协作工作台',
      dataset: { canvasAction: 'return-workroom' },
    }))
  } else {
    actionNodes.push(el('button', {
      type: 'button',
      className: `v5-canvas-action-btn v5-canvas-fullscreen-btn${isFullscreen ? ' is-active' : ''}`,
      title: isFullscreen ? '退出全屏 (Esc)' : '全屏展开',
      'aria-pressed': isFullscreen ? 'true' : 'false',
      dataset: { canvasAction: 'toggle-fullscreen' },
      on: { click: () => onToggleFullscreen?.() },
    }, isFullscreen ? el('span', { text: '✕ 退出' }) : el('span', { text: '⛶ 全屏' }), el('span', { className: 'v5-btn-ext', text: isFullscreen ? '全屏' : '展开' })))
    if (newTabUrl) {
      actionNodes.push(el('a', {
        className: 'v5-canvas-action-btn v5-canvas-newtab-btn',
        href: newTabUrl,
        target: '_blank',
        rel: 'noopener noreferrer',
        title: '在新标签页中独立预览此文档',
        dataset: { canvasAction: 'open-new-tab' },
      }, el('span', { text: '↗ 新' }), el('span', { className: 'v5-btn-ext', text: '标签' }), el('span', { text: '页' }), el('span', { className: 'v5-btn-ext', text: '打开' })))
    }
  }

  const actionGroup = el('div', { className: 'v5-canvas-window-actions', role: 'group', 'aria-label': '画布窗口操作' }, ...actionNodes)
  const host = scope.querySelector?.('.v5-vb-right') || scope.querySelector?.('.v5-a4-zb-r') || scope.querySelector?.('.v5-vdb-r')
  if (host) {
    host.appendChild(actionGroup)
  } else {
    for (const staleBar of scope.querySelectorAll?.('.v5-canvas-universal-bar') || []) staleBar.remove?.()
    const universalBar = el(
      'div',
      { className: 'v5-viewer-bar v5-canvas-universal-bar' },
      el('div', { className: 'v5-vb-left' }, el('span', { className: 'v5-vb-file', text: fallbackTitle || 'README.md' }), el('span', { className: 'v5-vb-meta', text: activeView === 'brief' ? '· 项目简报' : '· 预览视图' })),
      el('div', { className: 'v5-vb-right' }, actionGroup),
    )
    scope.replaceChildren(universalBar, ...(scope.childNodes || []))
  }
  syncCanvasFullscreenDom({ rootEl, scopeEl: scope, isFullscreen, isStandaloneMode })
}

export function attachCanvasExternalRefBanner(slotEl, file) {
  if (!slotEl || !file?.isExternalRef) return
  for (const stale of slotEl.querySelectorAll?.('.v5-canvas-ro-banner') || []) stale.remove?.()
  const banner = el('div', { className: 'v5-canvas-ro-banner', role: 'status', dataset: { testid: 'canvas-ro-banner' } },
    el('span', {
      className: 'v5-canvas-ro-left',
      text: file.stale
        ? `只读引用源已移除 · 原位置：${file.sourcePath || file.filename}`
        : `只读引用挂载 · 源位置：${file.sourcePath || file.filename}（零副本复制，当前工程不可覆盖源文件）`,
    }),
    el('span', { className: 'v5-canvas-ro-actions' },
      el('button', {
        type: 'button', className: 'v5-canvas-ro-btn', dataset: { testid: 'btn-canvas-ref-source' }, text: '查看源位置',
        on: { click: () => dispatchSafeWindowEvent('xuzhang:external-ref-action', { action: 'source-info', ref: file.externalRef || file }) },
      }),
      el('button', {
        type: 'button', className: 'v5-canvas-ro-btn', dataset: { testid: 'btn-canvas-ref-unmount' }, text: '移除引用',
        on: { click: () => dispatchSafeWindowEvent('xuzhang:external-ref-action', { action: 'unmount', ref: file.externalRef || file }) },
      }),
    ),
  )
  const bar = slotEl.querySelector?.('.v5-viewer-bar, .v5-a4-zoom-bar')
  if (bar && bar.parentNode) bar.after ? bar.after(banner) : bar.parentNode.insertBefore(banner, bar.nextSibling)
  else slotEl.prepend ? slotEl.prepend(banner) : slotEl.insertBefore?.(banner, slotEl.firstChild || null)
}

export function attachCanvasReplaceRefreshBanner(slotEl, { fileId, versionNum = 2, filename = '' } = {}) {
  if (!slotEl || !fileId) return
  for (const stale of slotEl.querySelectorAll?.('.v5-canvas-refresh-toast') || []) stale.remove?.()
  const banner = el('div', { className: 'v5-canvas-refresh-toast', role: 'status', dataset: { testid: 'canvas-refresh-toast' } },
    el('span', { className: 'v5-canvas-refresh-left', text: `✓ 「${filename || '当前文档'}」已更新至 v${versionNum}（历史版本已留存）` }),
    el('span', { className: 'v5-canvas-refresh-actions' },
      el('button', {
        type: 'button', className: 'v5-canvas-refresh-link', dataset: { testid: 'canvas-refresh-history-btn' }, text: '查看历史',
        on: { click: () => dispatchSafeWindowEvent('xuzhang:open-file-versions', { fileId }) },
      }),
      el('button', {
        type: 'button', className: 'v5-canvas-refresh-close', 'aria-label': '关闭提示', text: '×',
        on: { click: () => banner.remove?.() },
      }),
    ),
  )
  const bar = slotEl.querySelector?.('.v5-viewer-bar, .v5-a4-zoom-bar')
  if (bar && bar.parentNode) bar.after ? bar.after(banner) : bar.parentNode.insertBefore(banner, bar.nextSibling)
  else slotEl.prepend ? slotEl.prepend(banner) : slotEl.insertBefore?.(banner, slotEl.firstChild || null)
}
