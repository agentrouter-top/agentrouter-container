// Living Space View Controller (`v6-shell/space-view.js`).

import { buildFileDownloadUrl, fetchFileText } from '../../modules/api/project-files-annotations.js'
import { getChatProject, getPreviewFiles, getPreviewProject, state } from '../../modules/state.js'
import { opsCanvasViewer } from '../../modules/viewers/ops-canvas-viewer.js'
import { clearEl, formatRelativeTimeZh, h, resolveDoc } from '../v5-shell/dom-utils.js'
import { computeLatestDeliverableState } from '../v5-shell/latest-bundle-helper.js'
import { createV6Icon, isMiniprogramDevopsRecipe, v6Btn } from './icons.js'
import { getSpaceRenderer, listSpaceRenderers, registerSpaceRenderer, resolveSpaceRendererKind, unregisterSpaceRenderer } from './space-renderers.js'
import { countRunningBackgroundTasks } from './topbar.js'

export { listSpaceRenderers, registerSpaceRenderer, resolveSpaceRendererKind, unregisterSpaceRenderer }

export function createV6SpaceViewController({ mountEl = null, doc = null, ctx = {}, onVault = null, onFile = null, onSend = null, onUpload = null, devopsFetchFn = null } = {}) {
  const getDoc = () => resolveDoc(doc)
  let archOpen = false
  let draft = ''
  let devopsHost = null
  let devopsHandle = null
  let canvasEl = null
  let inputEl = null
  let mounted = false

  function destroyDevops() {
    devopsHandle?.destroy?.()
    devopsHandle = null
    if (devopsHost) clearEl(devopsHost)
  }

  function syncDevops(proj, files) {
    const d = getDoc()
    if (!d || !proj?.id || !isMiniprogramDevopsRecipe(state.definition)) { destroyDevops(); return null }
    if (!devopsHost) devopsHost = h('div', { id: 'v6-space-devops-host', class: 'v6-space-devops-host' }, [], d)
    const opsFile = files.find((f) => f && (f.filename === 'ops-decision.json' || /\.ops\.json$/i.test(String(f.filename || '')))) || { isVirtualOpsCanvas: true, filename: 'ops-decision.json' }
    const vctx = {
      definition: state.definition, project: proj, file: opsFile, files, events: state.events || [],
      fetchFileText: (fid) => fetchFileText(proj.id, fid),
      getDownloadUrl: (fid) => buildFileDownloadUrl(proj.id, fid),
      openFile: (fid) => { const hit = files.find((f) => f?.id === fid); if (hit) onFile?.(hit, 'read') },
      respondToCard: (id, p) => ctx.handleRespondCard?.(id, p),
      ...(typeof devopsFetchFn === 'function' ? { devopsFetchFn } : {}),
    }
    if (!devopsHandle) {
      void Promise.resolve(opsCanvasViewer.mount(devopsHost, vctx)).then((hdl) => {
        if (!mounted) hdl?.destroy?.()
        else devopsHandle = hdl
      })
    } else devopsHandle.updateContext?.(vctx)
    return devopsHost
  }

  function submit() {
    const text = String(inputEl?.value ?? draft).trim()
    if (!text) return
    draft = ''
    if (inputEl) inputEl.value = ''
    void onSend?.(text)
  }

  function ensureDom() {
    const d = getDoc()
    if (!d || !mountEl) return false
    if (canvasEl && inputEl && mountEl.childNodes?.length) return true
    mounted = true
    clearEl(mountEl)
    canvasEl = h('div', { id: 'v6-space-canvas', class: 'v6-space-canvas' }, [], d)
    inputEl = h('textarea', {
      id: 'v6-space-dock-input', class: 'v6-space-input', rows: '1', 'aria-label': '空间输入',
      on: {
        input: (e) => { draft = String(e.target?.value || '') },
        keydown: (e) => { if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) { e.preventDefault?.(); submit() } },
      },
    }, [], d)
    mountEl.appendChild(h('div', { id: 'v6-space-shell', class: 'v6-space-shell' }, [
      h('div', { class: 'v6-space-scroll' }, [canvasEl], d),
      h('div', { id: 'v6-space-dock', class: 'v6-space-dock' }, [
        h('div', { class: 'v6-space-composer' }, [
          v6Btn({ id: 'v6-space-dock-attach', class: 'v6-icon-btn v6-space-attach-btn', 'aria-label': '上传资料', on: { click: onUpload } }, [createV6Icon('plus', 19, '', d)], d),
          inputEl,
          v6Btn({ id: 'v6-space-dock-send', class: 'v6-icon-btn v6-space-send-btn', 'aria-label': '发送', on: { click: submit } }, [createV6Icon('up', 18, '', d)], d),
        ], d),
      ], d),
    ], d))
    return true
  }

  function render() {
    const d = getDoc()
    if (!d || !ensureDom()) return false
    const proj = getPreviewProject() || getChatProject() || state.activeProject || null
    const files = getPreviewFiles() || state.activeFiles || []
    const latestState = computeLatestDeliverableState(files, state.previewArtifacts)
    const updated = formatRelativeTimeZh(proj?.updatedAt || proj?.createdAt)
    if (inputEl) {
      inputEl.placeholder = proj?.title ? `在「${proj.title}」中交代更新或改稿…` : '交代主助理起草或新建空间…'
      if (inputEl.value !== draft) inputEl.value = draft
    }

    const devopsHostEl = syncDevops(proj, files)
    const renderFn = getSpaceRenderer(resolveSpaceRendererKind(state.definition))
    clearEl(canvasEl)
    canvasEl.appendChild(h('div', { class: 'v6-space-intro' }, [
      h('div', null, [
        createV6Icon('folder', 32, 'v6-space-intro-ico', d),
        h('h1', { id: 'v6-space-title', class: 'v6-space-title', text: proj?.title || '未选择空间' }, [], d),
        h('p', { class: 'v6-space-sync' }, [
          proj?.id ? h('span', { class: 'v6-live-dot', 'aria-hidden': 'true' }, [], d) : null,
          h('span', { text: proj?.id ? `与主对话持续同步${updated ? ` · ${updated}更新` : ''}` : '从左侧选择或新建空间' }, [], d),
        ], d),
      ], d),
      v6Btn({ id: 'v6-btn-space-manage', class: 'v6-manage-btn', on: { click: onVault } }, [
        createV6Icon('layers', 15, '', d), h('span', { text: '管理资产与记忆' }, [], d),
      ], d),
    ], d))

    const nodes = renderFn?.({
      doc: d, project: proj, files, latestState, runningCount: countRunningBackgroundTasks(state),
      archivedExpanded: archOpen, devopsHostEl,
      onToggleArchived: () => { archOpen = !archOpen; render() },
      onOpenFile: onFile, onUploadFiles: onUpload,
    })
    for (const n of Array.isArray(nodes) ? nodes : []) if (n) canvasEl.appendChild(n)
    return true
  }

  return {
    render,
    setArchivedExpanded: (next) => { archOpen = Boolean(next); render() },
    destroy: () => { mounted = false; destroyDevops(); canvasEl = inputEl = null; if (mountEl) clearEl(mountEl) },
  }
}
