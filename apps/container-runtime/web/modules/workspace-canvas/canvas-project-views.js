// Project-level canvas views: master-doc loading, empty project panorama,
// inline file-space explorer, and preview project switching.

import {
  buildFileDownloadUrl,
  getProjectMasterDoc as apiGetProjectMasterDoc,
  sharedFileContentUrl,
} from '../api.js'
import { createProjectPanorama } from '../../kit/elements/project-panorama.js'
import { createFileSpaceTree } from '../../kit/elements/file-space-tree.js'
import {
  isSharedSpaceScope,
  resolveFileSpaceScope,
} from './canvas-registry-core.js'
import { computeCanvasFilesSig } from './canvas-catalog.js'
import {
  buildVirtualMasterDocFile,
  isMasterDocAvailable,
} from './canvas-file-resolver.js'
import {
  getDefaultOpenFileForState,
  isFilePreviewableForState,
} from './canvas-viewer-resolver.js'

export function createCanvasProjectViews({
  state,
  headerMgr,
  fetchMasterDoc,
  callbacks,
  openFile,
  setProjectContext,
  unmountActiveViewer,
  clearUpdateBanner,
  syncOpenClasses,
  flushUnsavedDraft,
}) {
  function dispatchQuickPromptToChat(promptText) {
    const clean = String(promptText || '').trim()
    if (!clean) return false
    if (typeof callbacks.onQuickPrompt === 'function') {
      callbacks.onQuickPrompt(clean)
      return true
    }
    if (typeof document === 'undefined') return false
    const input = document.getElementById('chat-input')
    if (!input) return false
    if (input.disabled) {
      callbacks.onShowToast?.('当前输入框暂不可用', 'warn')
      return false
    }
    input.value = clean
    const form = document.getElementById('chat-form')
    if (form && typeof form.requestSubmit === 'function') {
      form.requestSubmit()
      return true
    }
    const sendBtn = document.getElementById('btn-chat-send')
    if (sendBtn && !sendBtn.disabled) {
      sendBtn.click()
      return true
    }
    input.focus?.()
    return true
  }

  async function loadMasterDoc(projectId, { autoOpen = false, manifestPath } = {}) {
    const pid = projectId || state.project?.id
    if (!pid) return null
    const fetchFn =
      typeof fetchMasterDoc === 'function'
        ? fetchMasterDoc
        : typeof globalThis.fetch === 'function'
          ? apiGetProjectMasterDoc
          : null
    if (!fetchFn) return null
    const probeSeq = ++state.masterDocProbeToken
    try {
      const doc = await fetchFn(pid, manifestPath ? { manifestPath } : undefined)
      if (probeSeq !== state.masterDocProbeToken || state.project?.id !== pid) {
        return doc || null
      }
      state.activeMasterDoc = doc && doc.available === true ? doc : null
      callbacks.onMasterDocLoaded?.(pid, doc || { available: false })
      if (isMasterDocAvailable(state.activeMasterDoc)) {
        if (autoOpen || (!state.activeFile && state.isOpen)) {
          await openFile(buildVirtualMasterDocFile(state, state.activeMasterDoc))
        } else if (state.isOpen && state.activeHeaderEl && state.activeFile) {
          headerMgr.refreshHeaderInPlace(state.activeFile)
        }
      }
      return doc || { available: false }
    } catch {
      // Fail-soft when /master-doc returns 404 or is unavailable
      if (probeSeq === state.masterDocProbeToken && state.project?.id === pid) {
        state.activeMasterDoc = null
      }
      return { available: false }
    }
  }

  function openEmptyProjectPreview(targetProject = state.project) {
    const nextSig = `${targetProject?.id || ''}:${targetProject?.archivedAt || ''}:${computeCanvasFilesSig(state.files)}`
    if (
      state.isOpen &&
      !state.activeFile &&
      state.lastPanoramaSig === nextSig &&
      state.activeBodyHost &&
      state.activeBodyHost.querySelector?.('#canvas-empty-state')
    ) {
      headerMgr.syncHeaderSpaceTrigger()
      return true
    }

    state.openToken += 1
    unmountActiveViewer()
    clearUpdateBanner()
    state.isDiffModeActive = false
    state.activeFile = null
    state.isOpen = true
    syncOpenClasses()

    const shell = headerMgr.renderPaneShell(null)
    if (!shell) return false

    const panorama = createProjectPanorama({
      project: targetProject,
      files: state.files,
      isPreviewable: (f) => isFilePreviewableForState(state, f),
      onOpenSpace: (tab) => callbacks.onOpenSpaceDrawer?.(tab),
      onOpenFile: (file) => {
        void openFile(file)
      },
      onQuickPrompt: dispatchQuickPromptToChat,
    })
    if (panorama) {
      shell.bodyHost.replaceChildren(panorama)
      state.lastPanoramaSig = nextSig
    }
    return true
  }

  async function switchPreviewProject(
    nextProject,
    { files: nextFiles, events: nextEvents, annotations: nextAnnotations, masterDoc: nextMasterDoc, chatProjectId: nextChatId } = {},
  ) {
    const resolvedProject =
      typeof nextProject === 'string' ? { id: nextProject, title: nextProject } : nextProject
    if (!resolvedProject?.id) return false

    if (state.activeViewerHandle?.hasUnsavedChanges?.()) {
      await flushUnsavedDraft()
    }

    setProjectContext({
      project: resolvedProject,
      ...(nextChatId !== undefined ? { chatProjectId: nextChatId } : {}),
      files: nextFiles ?? [],
      events: nextEvents ?? [],
      annotations: nextAnnotations ?? [],
      masterDoc: nextMasterDoc !== undefined ? nextMasterDoc : null,
      preserveOpenOnSwitch: true,
    })

    let resolvedMaster = nextMasterDoc !== undefined ? nextMasterDoc : null
    if (nextMasterDoc === undefined) {
      resolvedMaster = await loadMasterDoc(resolvedProject.id, { autoOpen: false })
    }

    if (isMasterDocAvailable(resolvedMaster)) {
      return openFile(buildVirtualMasterDocFile(state, resolvedMaster))
    }
    const fallbackFile = getDefaultOpenFileForState(state)
    if (fallbackFile) {
      return openFile(fallbackFile)
    }
    return openEmptyProjectPreview(resolvedProject)
  }

  function openSpaceExplorer(options = {}) {
    if (options && options.inline === true) {
      return openFileSpaceView(options)
    }
    callbacks.onOpenSpaceDrawer?.('project')
    return Promise.resolve(true)
  }

  function openFileSpaceView({
    workspaceTree = null,
    projects = [],
    uploadingFiles = [],
    onSelectFile = null,
    onAskAgentForDownload = null,
  } = {}) {
    state.openToken += 1
    unmountActiveViewer()
    clearUpdateBanner()
    state.lastPanoramaSig = ''
    state.isDiffModeActive = false
    state.activeFile = null
    state.isOpen = true
    syncOpenClasses()

    const shell = headerMgr.renderPaneShell(null)
    if (!shell) return Promise.resolve(false)

    const host = document.createElement('div')
    host.className = 'canvas-inline-space-host'
    const treeHandle = createFileSpaceTree({
      title: '文件空间',
      workspaceTree,
      projects,
      activeProject: state.project,
      files: state.files,
      sharedSpaces: state.sharedSpaces,
      uploadingFiles,
      activeFileId: null,
      isPreviewable: (f) => isFilePreviewableForState(state, f),
      getDownloadUrl: (file, root) => {
        const scope = resolveFileSpaceScope(file)
        if (isSharedSpaceScope(scope)) return sharedFileContentUrl(file.id, false)
        const pid = file.projectId || root?.projectId || state.project?.id
        return pid ? buildFileDownloadUrl(pid, file.id) : '#'
      },
      onSelectFile: (file, root) => {
        if (typeof onSelectFile === 'function') {
          onSelectFile(file, root)
        } else {
          void openFile(file)
        }
      },
      onAskAgentForDownload: (file, root) => {
        if (typeof onAskAgentForDownload === 'function') {
          onAskAgentForDownload(file, root)
        } else {
          dispatchQuickPromptToChat(`请给我「${file.filename}」的直接下载链接`)
        }
      },
    })
    if (treeHandle?.el) {
      host.appendChild(treeHandle.el)
      state.activeMountCleanup = () => treeHandle.destroy()
      state.activeViewerHandle = treeHandle
    }
    shell.bodyHost.replaceChildren(host)
    return Promise.resolve(true)
  }

  return {
    loadMasterDoc,
    openEmptyProjectPreview,
    switchPreviewProject,
    openSpaceExplorer,
    openFileSpaceView,
  }
}
