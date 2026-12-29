// Project context & shared-spaces synchronization, signature deduplication,
// and live viewer reconciliation on state updates.

import {
  isSharedSpaceScope,
  resolveFileSpaceScope,
} from './canvas-registry-core.js'
import {
  buildFileCatalog,
  computeCanvasFilesSig,
} from './canvas-catalog.js'
import {
  findKnownFileById,
  findPrimaryPluginArtifact,
  getAnnotationsForFile,
  isMasterDocAvailable,
} from './canvas-file-resolver.js'
import {
  getActivePluginDescriptor,
  getDefaultOpenFileForState,
  prefersAllAnnotationsForRecipe,
} from './canvas-viewer-resolver.js'

export function createCanvasProjectContextSync({
  state,
  splitResizer,
  headerMgr,
  fetchMasterDoc,
  autoCheckMasterDoc,
  openFile,
  close,
  loadMasterDoc,
}) {
  function setProjectContext({
    definition: nextDefinition,
    project: nextProject,
    chatProjectId: nextChatProjectId,
    isExplicitOperator: nextIsExplicitOperator,
    files: nextFiles = [],
    events: nextEvents = [],
    sharedSpaces: nextSharedSpaces,
    annotations: nextAnnotations,
    annotationPresets: nextPresets,
    masterDoc: nextMasterDoc,
    preserveOpenOnSwitch = false,
  }) {
    const prevProjectId = state.project?.id || null
    const nextProjectId = nextProject?.id || null
    const nextContextSig = [
      nextDefinition !== undefined ? nextDefinition?.id || '' : state.definition?.id || '',
      nextProjectId || '',
      nextProject?.updatedAt || '',
      nextProject?.archivedAt || '',
      nextProject?.status || '',
      nextChatProjectId !== undefined ? nextChatProjectId || '' : state.chatProjectId || '',
      nextIsExplicitOperator !== undefined ? (nextIsExplicitOperator ? 1 : 0) : (state.isExplicitOperator ? 1 : 0),
      computeCanvasFilesSig(nextFiles),
      `${Array.isArray(nextEvents) ? nextEvents.length : 0}:${nextEvents?.[nextEvents.length - 1]?.seq || 0}`,
      Array.isArray(nextAnnotations)
        ? `${nextAnnotations.length}:${nextAnnotations[nextAnnotations.length - 1]?.status || ''}`
        : 'keep',
      nextSharedSpaces
        ? `${nextSharedSpaces.customerFiles?.length || 0}:${nextSharedSpaces.studioFiles?.length || 0}`
        : 'keep',
      nextMasterDoc !== undefined
        ? `${nextMasterDoc?.available ? 1 : 0}:${nextMasterDoc?.docId || ''}:${nextMasterDoc?.version || ''}`
        : 'keep',
    ].join('|')
    if (prevProjectId && prevProjectId === nextProjectId && nextContextSig === state.lastProjectContextSig) {
      return
    }
    state.lastProjectContextSig = nextContextSig
    if (nextChatProjectId !== undefined) {
      state.chatProjectId = nextChatProjectId || null
    }
    if (nextIsExplicitOperator !== undefined) {
      state.isExplicitOperator = Boolean(nextIsExplicitOperator)
    }
    if (nextDefinition !== undefined) {
      state.definition = nextDefinition || null
      const activePlugin = getActivePluginDescriptor(state)
      const preferredWidth =
        activePlugin?.defaultChatWidthPct ??
        (state.definition?.canvasPluginId === 'sheet' ? 31 : null)
      if (!splitResizer.hasCustomChatPct() && preferredWidth !== null) {
        splitResizer.applyChatWidth(preferredWidth)
      }
    }
    state.project = nextProject || null
    state.files = Array.isArray(nextFiles) ? nextFiles : []
    state.events = Array.isArray(nextEvents) ? nextEvents : []
    if (Array.isArray(nextPresets) && nextPresets.length > 0) {
      state.annotationPresets = nextPresets
    }
    if (Array.isArray(nextAnnotations)) {
      state.annotations = [...nextAnnotations]
    } else if (prevProjectId !== nextProjectId) {
      state.annotations = []
    }
    if (nextMasterDoc !== undefined) {
      state.activeMasterDoc = nextMasterDoc && nextMasterDoc.available === true ? nextMasterDoc : null
    } else if (prevProjectId !== nextProjectId) {
      state.activeMasterDoc = null
    }
    if (nextSharedSpaces) {
      state.sharedSpaces = {
        studioFiles: Array.isArray(nextSharedSpaces.studioFiles) ? nextSharedSpaces.studioFiles : [],
        customerFiles: Array.isArray(nextSharedSpaces.customerFiles) ? nextSharedSpaces.customerFiles : [],
      }
    }
    state.catalog = buildFileCatalog(state.files, state.events, state.sharedSpaces)

    if (prevProjectId !== nextProjectId) {
      state.openFileIds = []
      // Preserve shared space cache entries across project switches; clear project-scoped entries
      for (const key of [...state.bufferCache.keys()]) {
        if (key.startsWith('project:')) state.bufferCache.delete(key)
      }
      if (
        !preserveOpenOnSwitch &&
        state.isOpen &&
        (!state.activeFile || !isSharedSpaceScope(resolveFileSpaceScope(state.activeFile)))
      ) {
        close()
      }
      if (nextProjectId && nextMasterDoc === undefined && (autoCheckMasterDoc || typeof fetchMasterDoc === 'function')) {
        void loadMasterDoc(nextProjectId, { autoOpen: false })
      }
      return
    }

    if (state.isOpen && state.activeHeaderEl) {
      headerMgr.syncHeaderSpaceTrigger()
    }

    if (state.isOpen && state.activeFile) {
      if (state.activeFile.isVirtualMasterDoc) {
        if (!isMasterDocAvailable(state.activeMasterDoc)) {
          const fallback = getDefaultOpenFileForState(state)
          if (fallback) void openFile(fallback)
          else close()
        } else if (state.activeViewerHandle?.setAnnotations && Array.isArray(nextAnnotations)) {
          state.activeViewerHandle.setAnnotations(state.annotations)
        }
        return
      }
      if (state.activeFile.isVirtualOpsCanvas) {
        const realPrimary = findPrimaryPluginArtifact(state)
        if (realPrimary) {
          void openFile(realPrimary)
          return
        }
      }
      const stillExists = findKnownFileById(state, state.activeFile.id)
      if (!stillExists) {
        close()
        return
      }
      const resolvedAnnotations = getAnnotationsForFile(state, stillExists)
      if (typeof state.activeViewerHandle?.updateContext === 'function') {
        state.activeViewerHandle.updateContext({
          definition: state.definition,
          project: state.project,
          files: state.files,
          events: state.events,
          sharedSpaces: state.sharedSpaces,
          annotations: resolvedAnnotations,
          allAnnotations: state.annotations,
          annotationPresets: state.annotationPresets,
        })
      } else if (state.activeViewerHandle?.setAnnotations && Array.isArray(nextAnnotations)) {
        state.activeViewerHandle.setAnnotations(
          prefersAllAnnotationsForRecipe(state) ? state.annotations : resolvedAnnotations,
        )
      }
    }
  }

  function setSharedSpaces(nextSharedSpaces) {
    state.sharedSpaces = {
      studioFiles: Array.isArray(nextSharedSpaces?.studioFiles) ? nextSharedSpaces.studioFiles : [],
      customerFiles: Array.isArray(nextSharedSpaces?.customerFiles) ? nextSharedSpaces.customerFiles : [],
    }
    state.catalog = buildFileCatalog(state.files, state.events, state.sharedSpaces)
    if (state.isOpen && state.activeFile && isSharedSpaceScope(resolveFileSpaceScope(state.activeFile))) {
      const stillExists = findKnownFileById(state, state.activeFile.id)
      if (!stillExists) {
        close()
      }
    }
  }

  return {
    setProjectContext,
    setSharedSpaces,
  }
}
