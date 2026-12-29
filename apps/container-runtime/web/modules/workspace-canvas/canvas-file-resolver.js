// Virtual file builders (master-doc / live ops), file lookup/resolution across
// project + shared spaces, annotation/activity filtering, and cached binary/text fetching.

import {
  fetchFileArrayBuffer,
  fetchSharedFileArrayBuffer,
} from '../api.js'
import { buildMasterDocDisplayModel } from '../../kit/preview-switcher-kit.js'
import {
  VIRTUAL_MASTER_DOC_ID,
  VIRTUAL_OPS_FILE_ID,
  isSharedSpaceScope,
  normalizeCanvasFile,
  resolveFileSpaceScope,
} from './canvas-registry-core.js'

export function isMasterDocAvailable(doc) {
  return Boolean(doc && doc.available === true && typeof doc.markdown === 'string')
}

export function buildVirtualMasterDocFile(state, doc = state.activeMasterDoc) {
  const model = buildMasterDocDisplayModel(doc)
  const cleanTitle = String(model.title || state.project?.title || '主文档总稿').trim() || '主文档总稿'
  return {
    id: VIRTUAL_MASTER_DOC_ID,
    filename: cleanTitle.endsWith('.md') ? cleanTitle : `${cleanTitle}.md`,
    displayTitle: cleanTitle,
    area: 'deliverables',
    mimeType: 'text/markdown',
    bytes: model.markdown.length,
    version: model.version || null,
    spaceScope: 'project',
    scope: 'project',
    isVirtualMasterDoc: true,
    masterDoc: doc,
  }
}

export function resolveAnnotationTargetIdForMasterDoc(state, modulePath = '') {
  const files = state.files
  if (modulePath && Array.isArray(files)) {
    const normPath = String(modulePath).replace(/\\/g, '/').replace(/^\/+/, '').toLowerCase()
    const matched = files.find((f) => {
      const fp = String(f?.path || f?.filename || '').replace(/\\/g, '/').replace(/^\/+/, '').toLowerCase()
      return fp === normPath || fp.endsWith(`/${normPath}`) || (normPath && normPath.endsWith(`/${fp}`))
    })
    if (matched?.id) return matched.id
  }
  const deliv = (files || []).find((f) => f?.area === 'deliverables' && f.id)
  if (deliv?.id) return deliv.id
  const anyFile = (files || []).find((f) => f?.id)
  if (anyFile?.id) return anyFile.id
  return state.activeMasterDoc?.docId || VIRTUAL_MASTER_DOC_ID
}

export function findPrimaryPluginArtifact(state) {
  const primaryNames = Array.isArray(state.definition?.canvasPolicy?.primaryArtifactFilenames)
    ? state.definition.canvasPolicy.primaryArtifactFilenames
    : []
  if (primaryNames.length === 0) return null
  for (const name of primaryNames) {
    const hit = state.catalog.groups.find(
      (g) => g.spaceScope === 'project' && g.latest?.file?.filename === name,
    )
    if (hit?.latest?.file) return hit.latest.file
  }
  return null
}

export function hasLiveOpsSignalContext(state) {
  if (state.definition?.canvasPluginId !== 'ops-canvas' || !state.project) return false
  return Boolean(
    state.project.intakeData?.signalCase ||
      state.events.some(
        (e) =>
          e?.payload?.kind === 'signal_received' ||
          e?.payload?.card?.type === 'approval_gate',
      ),
  )
}

export function buildVirtualOpsCanvasFile(state) {
  const primaryName = state.definition?.canvasPolicy?.primaryArtifactFilenames?.[0] || 'ops-decision.json'
  return {
    id: VIRTUAL_OPS_FILE_ID,
    filename: primaryName,
    area: state.definition?.spacePolicy?.decisionArtifactArea || 'deliverables',
    mimeType: 'application/json',
    bytes: 0,
    spaceScope: 'project',
    scope: 'project',
    isVirtualOpsCanvas: true,
  }
}

export function findKnownFileById(state, fileId) {
  if (fileId === VIRTUAL_MASTER_DOC_ID) {
    return isMasterDocAvailable(state.activeMasterDoc) ? buildVirtualMasterDocFile(state) : null
  }
  if (fileId === VIRTUAL_OPS_FILE_ID) {
    const realPrimary = findPrimaryPluginArtifact(state)
    if (realPrimary) return realPrimary
    if (hasLiveOpsSignalContext(state)) return buildVirtualOpsCanvasFile(state)
    return null
  }
  const inProj = state.files.find((f) => f.id === fileId)
  if (inProj) return normalizeCanvasFile(inProj, 'project')
  const inCust = (state.sharedSpaces?.customerFiles || []).find((f) => f.id === fileId)
  if (inCust) return normalizeCanvasFile(inCust, 'shared_customer')
  const inStudio = (state.sharedSpaces?.studioFiles || []).find((f) => f.id === fileId)
  if (inStudio) return normalizeCanvasFile(inStudio, 'shared_studio')
  return null
}

export function resolveFileByIdOrObj(state, fileOrId) {
  if (!fileOrId) return null
  if (typeof fileOrId === 'string') {
    return findKnownFileById(state, fileOrId)
  }
  if (fileOrId.isVirtualMasterDoc || fileOrId.id === VIRTUAL_MASTER_DOC_ID) {
    if (fileOrId.masterDoc && fileOrId.masterDoc.available === true) {
      return buildVirtualMasterDocFile(state, fileOrId.masterDoc)
    }
    return isMasterDocAvailable(state.activeMasterDoc) ? buildVirtualMasterDocFile(state) : null
  }
  if (fileOrId.isVirtualOpsCanvas || fileOrId.id === VIRTUAL_OPS_FILE_ID) {
    return findKnownFileById(state, VIRTUAL_OPS_FILE_ID) || buildVirtualOpsCanvasFile(state)
  }
  const id = fileOrId.id || fileOrId.fileId
  if (id) {
    const known = findKnownFileById(state, id)
    if (known) return known
  }
  const scope = resolveFileSpaceScope(fileOrId)
  return normalizeCanvasFile(
    {
      ...fileOrId,
      id: id || '',
      filename: fileOrId.filename || 'document',
      mimeType: fileOrId.mimeType || '',
      bytes: fileOrId.bytes ?? fileOrId.sizeBytes ?? 0,
      area: isSharedSpaceScope(scope) ? scope : fileOrId.area || 'deliverables',
      version: fileOrId.version || null,
      sha256: fileOrId.sha256 || '',
    },
    scope,
  )
}

export function getAnnotationsForFile(state, targetFile) {
  if (!targetFile) return []
  const targetIds = new Set([targetFile.id])
  const rawVer = typeof targetFile.version === 'string' ? targetFile.version : ''
  if (rawVer.startsWith('draft:')) {
    targetIds.add(rawVer.slice('draft:'.length))
  }
  const group = state.catalog.fileIdToGroup.get(targetFile.id)
  if (group) {
    const targetGroupEntry = group.versions.find((v) => v.file.id === targetFile.id)
    if (targetGroupEntry?.sourceFileId) {
      targetIds.add(targetGroupEntry.sourceFileId)
    }
  }
  return state.annotations.filter((ann) => targetIds.has(ann.targetId))
}

export function getActivitiesForFile(state, targetFile) {
  if (!targetFile || !Array.isArray(state.canvasActivities) || state.canvasActivities.length === 0) return []
  const group = state.catalog.fileIdToGroup.get(targetFile.id)
  const groupFileIds = new Set([targetFile.id])
  if (group) {
    for (const v of group.versions || []) {
      if (v?.file?.id) groupFileIds.add(v.file.id)
    }
  }
  const targetName = String(targetFile.filename || '').toLowerCase()
  return state.canvasActivities.filter((act) => {
    if (!act || act.action === 'idle') return false
    if (act.targetId && groupFileIds.has(act.targetId)) return true
    if (act.filename && targetName && act.filename.toLowerCase() === targetName) return true
    return false
  })
}

export function invalidateBufferCache(state, v5CanvasRuntime, fileIds = []) {
  const idSet = new Set((Array.isArray(fileIds) ? fileIds : [fileIds]).filter(Boolean))
  v5CanvasRuntime?.invalidateFiles?.([...idSet])
  if (idSet.size === 0) {
    state.bufferCache.clear()
    return
  }
  for (const key of [...state.bufferCache.keys()]) {
    for (const id of idSet) {
      if (key.includes(`:${id}:`)) {
        state.bufferCache.delete(key)
        break
      }
    }
  }
}

export async function cachedFetchBufferForFile(state, fileObjOrId, fallbackScope = 'project') {
  const resolved =
    typeof fileObjOrId === 'string'
      ? findKnownFileById(state, fileObjOrId) || { id: fileObjOrId, spaceScope: fallbackScope, sha256: '' }
      : normalizeCanvasFile(fileObjOrId, fallbackScope)

  const scope = resolveFileSpaceScope(resolved)
  const fileId = resolved.id
  if (isSharedSpaceScope(scope)) {
    const cacheKey = `space:${scope}:${fileId}:${resolved.sha256 || ''}`
    if (state.bufferCache.has(cacheKey)) {
      return state.bufferCache.get(cacheKey).slice(0)
    }
    const buf = await fetchSharedFileArrayBuffer(fileId)
    state.bufferCache.set(cacheKey, buf)
    return buf.slice(0)
  }

  if (!state.project) throw new Error('No active project')
  const cacheKey = `project:${state.project.id}:${fileId}:${resolved.sha256 || ''}`
  if (state.bufferCache.has(cacheKey)) {
    return state.bufferCache.get(cacheKey).slice(0)
  }
  const buf = await fetchFileArrayBuffer(state.project.id, fileId)
  state.bufferCache.set(cacheKey, buf)
  return buf.slice(0)
}

export async function cachedFetchTextForFile(state, fileObjOrId, fallbackScope = 'project') {
  const buf = await cachedFetchBufferForFile(state, fileObjOrId, fallbackScope)
  return new TextDecoder('utf-8').decode(buf)
}
