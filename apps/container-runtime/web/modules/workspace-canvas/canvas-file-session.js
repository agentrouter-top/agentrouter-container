// Active file viewer session lifecycle: opening files, focusing anchors,
// annotation & activity sync, and live file-update notifications.

import {
  isSharedSpaceScope,
  resolveFileSpaceScope,
} from './canvas-registry-core.js'
import { mountFallbackViewer } from './canvas-dialogs-and-drop.js'
import {
  collapseDownloadChromeToOverflowMenu,
  renderCanvasErrorCard,
  renderCanvasLoadingState,
  renderFileUpdateBanner,
} from './canvas-chrome-widgets.js'
import {
  getActivitiesForFile,
  getAnnotationsForFile,
  isMasterDocAvailable,
  resolveFileByIdOrObj,
} from './canvas-file-resolver.js'
import {
  prefersAllAnnotationsForRecipe,
  resolveMatchedViewer,
} from './canvas-viewer-resolver.js'
import {
  buildViewerMountContext,
  mountVirtualMasterDoc,
} from './canvas-viewer-context.js'

export function createCanvasFileSession({
  state,
  paneEl,
  headerMgr,
  resolveStageEl,
  compileMasterDoc,
  callbacks,
  unmountActiveViewer,
  clearOverflowCleanup,
  clearUpdateBanner,
  syncOpenClasses,
  flushUnsavedDraft,
  invalidateBufferCache,
  close,
}) {
  function setAnnotations(nextAnnotations = []) {
    state.annotations = Array.isArray(nextAnnotations) ? [...nextAnnotations] : []
    if (state.isOpen && state.activeFile && state.activeViewerHandle?.setAnnotations) {
      state.activeViewerHandle.setAnnotations(
        state.activeFile.isVirtualMasterDoc || prefersAllAnnotationsForRecipe(state)
          ? state.annotations
          : getAnnotationsForFile(state, state.activeFile),
      )
    }
  }

  function upsertAnnotation(annotation) {
    if (!annotation || !annotation.id) return
    const idx = state.annotations.findIndex((a) => a.id === annotation.id)
    if (idx >= 0) {
      state.annotations[idx] = annotation
    } else {
      state.annotations.push(annotation)
    }
    if (state.isOpen && state.activeFile && state.activeViewerHandle?.setAnnotations) {
      state.activeViewerHandle.setAnnotations(
        state.activeFile.isVirtualMasterDoc || prefersAllAnnotationsForRecipe(state)
          ? state.annotations
          : getAnnotationsForFile(state, state.activeFile),
      )
    }
  }

  async function openFile(fileOrId, options = {}) {
    if (options.confirmIfDirty && state.activeViewerHandle?.hasUnsavedChanges?.()) {
      const saved = await flushUnsavedDraft()
      if (
        !saved &&
        typeof window !== 'undefined' &&
        !window.confirm('自动保存草稿失败，切换版本或文件将丢失未保存改动，确定继续吗？')
      ) {
        return false
      }
    }

    const target = resolveFileByIdOrObj(state, fileOrId)
    if (!target) {
      callbacks.onShowToast?.('未找到可预览的文件', 'warn')
      return false
    }
    const targetScope = resolveFileSpaceScope(target)
    if (!isSharedSpaceScope(targetScope) && !state.project) {
      callbacks.onShowToast?.('请先进入一个项目再预览项目文件', 'warn')
      return false
    }

    const token = ++state.openToken
    unmountActiveViewer()
    state.lastPanoramaSig = ''
    state.isDiffModeActive = Boolean(options.diff)
    state.activeFile = target
    if (target.id && !state.openFileIds.includes(target.id)) {
      const targetGroup = state.catalog.fileIdToGroup.get(target.id)
      const sameGroupIdx = targetGroup
        ? state.openFileIds.findIndex((id) => state.catalog.fileIdToGroup.get(id)?.groupKey === targetGroup.groupKey)
        : -1
      if (sameGroupIdx >= 0) {
        state.openFileIds[sameGroupIdx] = target.id
      } else {
        state.openFileIds = [...state.openFileIds.slice(-7), target.id]
      }
    }
    state.isOpen = true
    syncOpenClasses()

    const shell = headerMgr.renderPaneShell(target)
    if (!shell) return false

    shell.bodyHost.replaceChildren(renderCanvasLoadingState())
    const matchedViewer = resolveMatchedViewer(state, target)

    clearUpdateBanner()
    const ctx = buildViewerMountContext({
      state,
      paneEl,
      target,
      targetScope,
      shell,
      options,
      callbacks,
      openFile,
      close,
      refreshHeaderInPlace: headerMgr.refreshHeaderInPlace,
      invalidateBufferCache,
      upsertAnnotation,
    })

    try {
      let mountResult
      if (target.isVirtualMasterDoc && isMasterDocAvailable(target.masterDoc || state.activeMasterDoc)) {
        mountResult = mountVirtualMasterDoc({
          bodyHost: shell.bodyHost,
          actionsSlot: shell.actionsSlot,
          target,
          docPayload: target.masterDoc || state.activeMasterDoc,
          ctx,
          state,
          compileMasterDoc,
          callbacks,
          close,
        })
      } else {
        mountResult = matchedViewer
          ? await matchedViewer.mount(shell.bodyHost, ctx)
          : mountFallbackViewer(shell.bodyHost, ctx)
      }

      if (token !== state.openToken) {
        if (mountResult && typeof mountResult.destroy === 'function') {
          mountResult.destroy()
        }
        return false
      }

      state.activeViewerHandle = mountResult && typeof mountResult === 'object' ? mountResult : null
      state.activeCtx = ctx
      clearOverflowCleanup()
      state.activeOverflowCleanup = collapseDownloadChromeToOverflowMenu(shell.actionsSlot, target, ctx)
      if (mountResult && typeof mountResult.destroy === 'function') {
        state.activeMountCleanup = mountResult.destroy
      } else if (typeof mountResult === 'function') {
        state.activeMountCleanup = mountResult
      }
      if (options.focusAnchor && state.activeViewerHandle?.focusAnchor) {
        await state.activeViewerHandle.focusAnchor(options.focusAnchor)
      }
      return true
    } catch (err) {
      if (token !== state.openToken) return false
      shell.bodyHost.replaceChildren(renderCanvasErrorCard(err, ctx.getDownloadUrl(target.id)))
      return false
    }
  }

  async function openAndFocus(fileId, anchor) {
    const resolvedId = fileId || anchor?.targetId
    if (!resolvedId) return false
    const target = resolveFileByIdOrObj(state, resolvedId)
    if (!target) {
      callbacks.onShowToast?.('未找到批注关联的目标文档', 'warn')
      return false
    }
    if (state.isOpen && state.activeFile && state.activeFile.id === target.id && state.activeViewerHandle?.focusAnchor) {
      await state.activeViewerHandle.focusAnchor(anchor)
      return true
    }
    return openFile(target, { focusAnchor: anchor })
  }

  function setCanvasActivity(nextActivities = []) {
    state.canvasActivities = Array.isArray(nextActivities) ? [...nextActivities] : []
    if (state.isOpen && state.activeFile && state.activeViewerHandle?.setCanvasActivity) {
      state.activeViewerHandle.setCanvasActivity(getActivitiesForFile(state, state.activeFile))
    }
  }

  function notifyFileUpdated(payload) {
    if (!payload || !payload.fileId) return
    invalidateBufferCache([payload.fileId, payload.previousFileId].filter(Boolean))
    if (!state.isOpen || !state.activeFile || !paneEl) return

    const headerInfo = headerMgr.refreshHeaderInPlace(state.activeFile)
    if (headerInfo && state.activeCtx) {
      state.activeCtx.versions = headerInfo.versions
      state.activeCtx.currentVersionLabel = headerInfo.currentVersionLabel
      state.activeCtx.previousVersionFile = headerInfo.previousVersionEntry?.file || null
      state.activeCtx.previousVersionLabel = headerInfo.previousVersionEntry?.versionLabel || null
      state.activeCtx.nextVersionFile = headerInfo.nextVersionEntry?.file || null
      state.activeCtx.nextVersionLabel = headerInfo.nextVersionEntry?.versionLabel || null
    }

    const activeGroup = state.catalog.fileIdToGroup.get(state.activeFile.id)
    const sameGroup =
      state.activeFile.id === payload.fileId ||
      (Boolean(payload.previousFileId) &&
        (state.activeFile.id === payload.previousFileId ||
          state.activeFile.version === `draft:${payload.previousFileId}`)) ||
      Boolean(activeGroup?.versions?.some((v) => v.file.id === payload.fileId))

    if (!sameGroup) return

    clearUpdateBanner()
    const hasUnsaved = Boolean(state.activeViewerHandle?.hasUnsavedChanges?.())
    if (!hasUnsaved) {
      void openFile(payload.fileId)
      callbacks.onShowToast?.(`已更新至 ${payload.version || '最新版本'}`, 'info', 2800)
      return
    }

    const banner = renderFileUpdateBanner({
      payload,
      hasUnsaved,
      onDiff: () => {
        if (!state.activeViewerHandle?.hasUnsavedChanges?.() && state.activeFile?.id === payload.fileId && state.activeViewerHandle?.setDiffMode) {
          clearUpdateBanner()
          void state.activeViewerHandle.setDiffMode(true)
        } else {
          void openFile(payload.fileId, { diff: true, confirmIfDirty: true })
        }
      },
      onSwitch: () => {
        void openFile(payload.fileId, { confirmIfDirty: true })
      },
      onDismiss: () => clearUpdateBanner(),
    })
    state.activeUpdateBannerEl = banner
    const stageEl = resolveStageEl() || paneEl
    const shellNode = state.activeBodyHost?.parentNode
    if (shellNode && shellNode.parentNode === stageEl) {
      stageEl.insertBefore(banner, shellNode)
    } else if (state.activeBodyHost && state.activeBodyHost.parentNode === stageEl) {
      stageEl.insertBefore(banner, state.activeBodyHost)
    } else {
      stageEl.appendChild(banner)
    }
  }

  return {
    openFile,
    openAndFocus,
    setAnnotations,
    upsertAnnotation,
    setCanvasActivity,
    notifyFileUpdated,
  }
}
