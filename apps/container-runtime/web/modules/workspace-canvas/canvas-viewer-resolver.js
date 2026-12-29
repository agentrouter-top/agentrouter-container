// Local + global viewer resolution, plugin capability derivation,
// previewability checks, and recipe-aware default open-file selection.

import {
  getFileExtension,
  isCanvasPreviewableFile,
  listRegisteredCanvasViewers,
} from './canvas-registry-core.js'
import {
  buildVirtualMasterDocFile,
  buildVirtualOpsCanvasFile,
  findPrimaryPluginArtifact,
  hasLiveOpsSignalContext,
  isMasterDocAvailable,
} from './canvas-file-resolver.js'

export function registerLocalViewer(state, viewerDef) {
  if (!viewerDef || !viewerDef.id || typeof viewerDef.match !== 'function' || typeof viewerDef.mount !== 'function') {
    throw new Error('Invalid canvas viewer definition')
  }
  const idx = state.localViewers.findIndex((v) => v.id === viewerDef.id)
  if (idx >= 0) state.localViewers[idx] = viewerDef
  else state.localViewers.push(viewerDef)
  state.localViewers.sort((a, b) => (b.priority || 0) - (a.priority || 0))
}

export function unregisterLocalViewer(state, viewerId) {
  const idx = state.localViewers.findIndex((v) => v.id === viewerId)
  if (idx < 0) return false
  state.localViewers.splice(idx, 1)
  return true
}

export function listMergedViewers(state) {
  const byId = new Map()
  for (const v of listRegisteredCanvasViewers()) {
    byId.set(v.id, v)
  }
  for (const v of state.localViewers) {
    byId.set(v.id, v)
  }
  return Array.from(byId.values()).sort((a, b) => (b.priority || 0) - (a.priority || 0))
}

export function getActivePluginDescriptor(state) {
  if (!state.activeCanvasRegistry || !state.definition?.canvasPluginId) return null
  return state.activeCanvasRegistry.getPlugin?.(state.definition.canvasPluginId) || null
}

export function prefersAllAnnotationsForRecipe(state) {
  const plugin = getActivePluginDescriptor(state)
  if (plugin) return Boolean(plugin.prefersAllAnnotations)
  return state.definition?.canvasPluginId === 'sheet'
}

export function deriveMatchCapabilities(state) {
  const list = Array.isArray(state.definition?.primitives) ? state.definition.primitives : []
  const enabled = {}
  for (const p of list) {
    if (p?.id) enabled[p.id] = p.enabled !== false
  }
  return {
    primitives: enabled,
    canvasPluginId: state.definition?.canvasPluginId || null,
    workspaceAccess: state.definition?.spacePolicy?.workspaceAccess || 'subject_only',
  }
}

export function buildMatchContext(state) {
  return {
    definition: state.definition,
    recipe: state.definition,
    project: state.project,
    files: state.files,
    events: state.events,
    sharedSpaces: state.sharedSpaces,
    annotations: state.annotations,
    annotationPresets: state.annotationPresets,
    capabilities: deriveMatchCapabilities(state),
  }
}

export function isFilePreviewableForState(state, file) {
  if (!file) return false
  const ext = getFileExtension(file.filename)
  const mime = String(file.mimeType || '').toLowerCase()
  if (ext === '.svg' || mime === 'image/svg+xml') return false
  if (mime.startsWith('audio/')) return false
  if (isCanvasPreviewableFile(file)) return true
  const matchCtx = buildMatchContext(state)
  if (state.activeCanvasRegistry) {
    try {
      if (
        state.activeCanvasRegistry.resolveCanvasPlugin({
          file,
          recipe: state.definition,
          definition: state.definition,
          capabilities: matchCtx.capabilities,
          context: matchCtx,
        })
      ) {
        return true
      }
    } catch {
      // fall through to viewer list
    }
  }
  return state.localViewers.some((v) => {
    try {
      return Boolean(v.match(file, matchCtx))
    } catch {
      return false
    }
  })
}

export function resolveMatchedViewer(state, target) {
  const matchCtx = buildMatchContext(state)
  const mergedViewers = listMergedViewers(state)

  let matchedViewer = null
  if (state.activeCanvasRegistry) {
    const matchedPlugin = state.activeCanvasRegistry.resolveCanvasPlugin({
      file: target,
      recipe: state.definition,
      definition: state.definition,
      capabilities: matchCtx.capabilities,
      context: matchCtx,
    })
    if (matchedPlugin) {
      const pluginAliases = new Set([matchedPlugin.id, ...(matchedPlugin.aliases || [])])
      const pluginViewerIdSet = new Set(
        state.activeCanvasRegistry.getPluginViewerIds?.(matchedPlugin.id) || matchedPlugin.viewerIds || [],
      )
      matchedViewer =
        mergedViewers.find((v) => {
          const belongs =
            (v.pluginId && pluginAliases.has(v.pluginId)) || pluginViewerIdSet.has(v.id)
          if (!belongs) return false
          try {
            return Boolean(v.match(target, matchCtx))
          } catch {
            return false
          }
        }) ||
        (typeof matchedPlugin.mount === 'function'
          ? {
              id: matchedPlugin.id,
              pluginId: matchedPlugin.id,
              priority: matchedPlugin.priority,
              mount: matchedPlugin.mount,
            }
          : null)
    }
  }

  if (!matchedViewer) {
    const preferredPlugin = getActivePluginDescriptor(state)
    const preferredIds = new Set(
      [state.definition?.canvasPluginId, preferredPlugin?.id, ...(preferredPlugin?.aliases || [])].filter(Boolean),
    )
    matchedViewer =
      mergedViewers.find((v) => {
        try {
          return Boolean(
            v.pluginId &&
              preferredIds.size > 0 &&
              preferredIds.has(v.pluginId) &&
              v.match(target, matchCtx),
          )
        } catch {
          return false
        }
      }) ||
      mergedViewers.find((v) => {
        try {
          return Boolean(v.match(target, matchCtx))
        } catch {
          return false
        }
      })
  }

  return matchedViewer
}

export function getDefaultOpenFileForState(state) {
  const isSheetRecipe =
    state.definition?.canvasPluginId === 'sheet' || state.definition?.canvasPluginId === 'sheet-canvas'
  if (
    isMasterDocAvailable(state.activeMasterDoc) &&
    state.definition?.canvasPluginId !== 'ops-canvas' &&
    !isSheetRecipe
  ) {
    return buildVirtualMasterDocFile(state)
  }
  const primaryArtifact = findPrimaryPluginArtifact(state)
  if (primaryArtifact && isFilePreviewableForState(state, primaryArtifact)) {
    return primaryArtifact
  }
  const activePlugin = getActivePluginDescriptor(state)
  const preferredExts =
    activePlugin?.primaryExtensions?.length > 0 && state.definition?.canvasPluginId !== 'ops-canvas'
      ? activePlugin.primaryExtensions
      : isSheetRecipe
        ? ['.xlsx', '.xls', '.csv', '.sheet.json']
        : []
  if (preferredExts.length > 0) {
    // Non-sheet recipes (e.g. Doc Studio) NEVER auto-open raw `inputs/` files as deliverables
    const eligibleGroups = state.catalog.groups.filter(
      (g) => g.spaceScope === 'project' && (isSheetRecipe || g.area === 'deliverables'),
    )
    for (const ext of preferredExts) {
      const hit = eligibleGroups.find((g) => {
        const fname = String(g.latest?.file?.filename || '').toLowerCase()
        const matchesExt = ext.indexOf('.', 1) > 0 ? fname.endsWith(ext) : getFileExtension(fname) === ext
        return matchesExt && isFilePreviewableForState(state, g.latest.file)
      })
      if (hit) return hit.latest.file
    }
  }
  const deliverable = state.catalog.groups.find(
    (g) =>
      g.spaceScope === 'project' &&
      g.area === 'deliverables' &&
      isFilePreviewableForState(state, g.latest.file),
  )
  if (deliverable) return deliverable.latest.file
  if (hasLiveOpsSignalContext(state)) {
    return buildVirtualOpsCanvasFile(state)
  }
  return null
}
