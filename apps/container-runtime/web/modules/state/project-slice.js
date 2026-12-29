// Project chat/preview selectors, sync mutators, deliverable & lifecycle predicates.

import { state } from './store.js'

export function isUploadLocked(project) {
  if (!project) return false
  return project.workflowMode === 'consult' && !project.uploadUnlocked
}

export function isProjectArchived(project) {
  return Boolean(project && project.archivedAt)
}

export function isProjectClosed(project) {
  if (!project) return false
  // Continuous engineering repo lifecycle: accepting a deliverable (`completed`) must NOT brick chat!
  // Only hard-cancelled or purged projects disable C3 chat; sending a message auto-reopens `completed`.
  return Boolean(project.purgedAt) || project.status === 'cancelled'
}

export function isBlankProject(project) {
  return Boolean(project && project.intakeData?.entry === 'blank_project')
}

export function isManualReleaseProject(project) {
  return Boolean(project && project.deliveryReleaseMode === 'manual_release')
}

export function hasDeliverableFiles(files = state.activeFiles) {
  return Array.isArray(files) && files.some((f) => f && f.area === 'deliverables')
}

export function isStarterTemplateDeliverable(file, project = null) {
  if (!file) return false
  const ver = String(file.version || '').trim().toLowerCase()
  if (ver === 'v0.1' || ver === '0.1') return true
  if (project?.intakeData?.starterTemplateFileId && file.id === project.intakeData.starterTemplateFileId) {
    return true
  }
  const relPath = String(file.path || '').toLowerCase()
  const fname = String(file.filename || '').toLowerCase()
  if (relPath.startsWith('v0.1/') || /_范本(?:\.[^.]+)?$/.test(fname)) {
    return true
  }
  return false
}

export function hasPostStarterDeliverables(files = state.activeFiles, project = state.activeProject) {
  return (
    Array.isArray(files) &&
    files.some((f) => f && f.area === 'deliverables' && !isStarterTemplateDeliverable(f, project))
  )
}

export function getStudioStatus(project) {
  return state.studioStatus || project?.studioStatus || { state: 'idle', taskType: null, summary: null }
}

export function getChatProjectId(s = state) {
  return s?.chatProjectId || s?.activeProjectId || null
}

export function getChatProject(s = state) {
  return s?.chatProject || s?.activeProject || null
}

export function getPreviewProjectId(s = state) {
  return s?.previewProjectId || s?.activeProjectId || null
}

export function getPreviewProject(s = state) {
  if (!s) return null
  if (s.previewProjectId && s.previewProject && s.previewProject.id === s.previewProjectId) {
    return s.previewProject
  }
  if (s.previewProject && !s.previewProjectId) return s.previewProject
  if (s.previewProjectId && s.activeProject && s.activeProject.id === s.previewProjectId) {
    return s.activeProject
  }
  return s.previewProject || s.activeProject || null
}

export function getPreviewFiles(s = state) {
  if (!s) return []
  const previewId = getPreviewProjectId(s)
  const chatId = getChatProjectId(s)
  if (previewId && chatId && previewId !== chatId) {
    return Array.isArray(s.previewFiles) ? s.previewFiles : []
  }
  if (Array.isArray(s.previewFiles) && s.previewFiles.length > 0) {
    return s.previewFiles
  }
  return Array.isArray(s.activeFiles) ? s.activeFiles : []
}

export function getPreviewAnnotations(s = state) {
  if (!s) return []
  const previewId = getPreviewProjectId(s)
  const chatId = getChatProjectId(s)
  if (previewId && chatId && previewId !== chatId) {
    return Array.isArray(s.previewAnnotations) ? s.previewAnnotations : []
  }
  if (Array.isArray(s.previewAnnotations) && s.previewAnnotations.length > 0) {
    return s.previewAnnotations
  }
  return Array.isArray(s.annotations) ? s.annotations : []
}

export function isPreviewDetachedFromChat(s = state) {
  const previewId = getPreviewProjectId(s)
  const chatId = getChatProjectId(s)
  return Boolean(previewId && chatId && previewId !== chatId)
}

export function syncChatAndPreviewProject({
  project = null,
  files = [],
  folders = undefined,
  externalRefs = undefined,
  trashCount = undefined,
  annotations = [],
  masterDoc = null,
} = {}) {
  const prevPid = state.previewProjectId
  const pid = project?.id || null
  const projectChanged = pid !== prevPid
  state.chatProjectId = pid
  state.chatProject = project
  state.activeProjectId = pid
  state.activeProject = project
  state.activeFiles = Array.isArray(files) ? files : []
  state.annotations = Array.isArray(annotations) ? annotations : []
  state.previewProjectId = pid
  state.previewProject = project
  state.previewFiles = Array.isArray(files) ? files : []
  if (folders !== undefined) {
    state.previewFolders = Array.isArray(folders) ? folders : []
  } else if (projectChanged || !pid) {
    state.previewFolders = []
  }
  if (externalRefs !== undefined) {
    state.previewExternalRefs = Array.isArray(externalRefs) ? externalRefs : []
  } else if (projectChanged || !pid) {
    state.previewExternalRefs = []
  }
  if (trashCount !== undefined) {
    state.previewTrashCount = Math.max(0, Number(trashCount) || 0)
  } else if (projectChanged || !pid) {
    state.previewTrashCount = 0
  }
  if (projectChanged || !pid) {
    state.activePreviewFile = null
    state.activeCanvasFileId = null
    state.previewArtifacts = []
    state.previewArtifactCounts = null
    state.previewArtifactConfig = null
    state.artifactFreshDot = false
    state.a3PopoverOpen = false
    if (state.treeSelectedIds instanceof Set) state.treeSelectedIds.clear()
    else state.treeSelectedIds = new Set()
    state.treeSelectionAnchorId = null
    state.treeEditingNodeKey = null
  }
  state.previewAnnotations = Array.isArray(annotations) ? annotations : []
  state.previewMasterDoc = masterDoc
  if (pid && state.previewUpdatedProjectIds?.[pid]) {
    delete state.previewUpdatedProjectIds[pid]
  }
}

export function markPreviewProjectUpdated(projectId, timestampMs = Date.now()) {
  if (!projectId) return
  if (!state.previewUpdatedProjectIds || typeof state.previewUpdatedProjectIds !== 'object') {
    state.previewUpdatedProjectIds = {}
  }
  if (getPreviewProjectId(state) === projectId) return
  state.previewUpdatedProjectIds[projectId] = timestampMs
}

export function clearPreviewProjectUpdated(projectId) {
  if (!projectId || !state.previewUpdatedProjectIds) return
  delete state.previewUpdatedProjectIds[projectId]
}
