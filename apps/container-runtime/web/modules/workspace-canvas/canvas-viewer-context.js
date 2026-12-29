// Viewer mount context factory (annotations, draft autosave, Quote-to-Chat bridge,
// download/export URLs) and virtual master-doc viewer mounting.

import {
  buildFileDownloadUrl,
  buildFileExportUrl,
  compileProjectMasterDoc as apiCompileProjectMasterDoc,
  createAnnotation as apiCreateAnnotation,
  saveDraftFile as apiSaveDraftFile,
  sharedFileContentUrl,
  sharedFileExportUrl,
  updateAnnotation as apiUpdateAnnotation,
} from '../api.js'
import {
  buildPreviewContextPayload,
  mountLinkedMasterDocView,
  resolveMasterDocModuleForHeading,
} from '../../kit/preview-switcher-kit.js'
import {
  isSharedSpaceScope,
  normalizeCanvasFile,
} from './canvas-registry-core.js'
import { buildFileCatalog } from './canvas-catalog.js'
import { triggerBlobDownload } from './canvas-dialogs-and-drop.js'
import {
  cachedFetchBufferForFile,
  cachedFetchTextForFile,
  getActivitiesForFile,
  getAnnotationsForFile,
  isMasterDocAvailable,
  resolveAnnotationTargetIdForMasterDoc,
} from './canvas-file-resolver.js'

export function buildViewerMountContext({
  state,
  paneEl,
  target,
  targetScope,
  shell,
  options,
  callbacks,
  openFile,
  close,
  refreshHeaderInPlace,
  invalidateBufferCache,
  upsertAnnotation,
}) {
  const ctx = {
    definition: state.definition,
    project: state.project,
    isExplicitOperator: state.isExplicitOperator,
    file: target,
    spaceScope: targetScope,
    files: state.files,
    events: state.events,
    sharedSpaces: state.sharedSpaces,
    annotationPresets: state.annotationPresets,
    annotations: getAnnotationsForFile(state, target),
    allAnnotations: state.annotations,
    canvasActivities: getActivitiesForFile(state, target),
    versions: shell.versions,
    currentVersionLabel: shell.currentVersionLabel,
    previousVersionFile: shell.previousVersionEntry?.file || null,
    previousVersionLabel: shell.previousVersionEntry?.versionLabel || null,
    nextVersionFile: shell.nextVersionEntry?.file || null,
    nextVersionLabel: shell.nextVersionEntry?.versionLabel || null,
    toolbarActionsEl: shell.actionsSlot,
    initialDiffMode: Boolean(options.diff),
    isSpaceSidebarVisible: () => false,
    onDiffModeChange: (active) => {
      state.isDiffModeActive = Boolean(active)
      if (paneEl) paneEl.classList.toggle('is-diff-active', state.isDiffModeActive)
    },
    fetchFileBuffer: (fileId = target.id) => cachedFetchBufferForFile(state, fileId, targetScope),
    fetchFileText: (fileId = target.id) => cachedFetchTextForFile(state, fileId, targetScope),
    getDownloadUrl: (fileId = target.id) => {
      if (isSharedSpaceScope(targetScope)) {
        return sharedFileContentUrl(fileId, false)
      }
      return state.project ? buildFileDownloadUrl(state.project.id, fileId) : '#'
    },
    getDocxExportUrl: (fileId = target.id) => {
      if (isSharedSpaceScope(targetScope)) {
        return sharedFileExportUrl(fileId, 'docx')
      }
      return state.project ? buildFileExportUrl(state.project.id, fileId, 'docx') : '#'
    },
    openFile: (nextId, nextOpts) => openFile(nextId, nextOpts),
    openSpaceDrawer: (tab = 'project') => callbacks.onOpenSpaceDrawer?.(tab),
    respondToCard: (cardId, payload) => callbacks.onRespondCard?.(cardId, payload),
    uploadFiles: (pickedFiles) => callbacks.onUploadProjectFiles?.(pickedFiles),
    onQuotaBlocked: (err) => callbacks.onQuotaBlocked?.(err),
    submitStagedAnnotations: () => callbacks.onSubmitStaged?.(),
    clearStagedAnnotations: () => callbacks.onClearStaged?.(),
    showToast: (msg, tone) => callbacks.onShowToast?.(msg, tone),
    createAnnotation: async ({ anchor, presetId, comment, metadata }) => {
      if (!state.project) throw new Error('请先进入项目再添加批注')
      const sectionTitle =
        metadata?.sectionTitle || anchor?.locator?.sectionTitle || ''
      const resolvedMod =
        !metadata?.moduleId && isMasterDocAvailable(state.activeMasterDoc)
          ? resolveMasterDocModuleForHeading({
              sourceMap: state.activeMasterDoc?.sourceMap,
              sectionTitle,
            })
          : null
      const moduleId =
        metadata?.moduleId ||
        anchor?.locator?.custom?.moduleId ||
        resolvedMod?.moduleId ||
        undefined
      const modulePath =
        metadata?.modulePath ||
        anchor?.locator?.custom?.modulePath ||
        resolvedMod?.path ||
        undefined
      const previewCtx = buildPreviewContextPayload({
        previewProjectId: state.project.id,
        previewProjectTitle: state.project.title,
        moduleId,
        modulePath,
        sectionTitle,
        fileId: anchor?.targetId || target.id,
        filename: target.filename,
        chatProjectId: state.chatProjectId,
      })
      const enrichedMetadata = {
        ...(metadata || {}),
        ...previewCtx,
      }
      const enrichedAnchor = anchor
        ? {
            ...anchor,
            locator: {
              ...(anchor.locator || {}),
              ...(sectionTitle ? { sectionTitle } : {}),
              custom: {
                ...(anchor.locator?.custom || {}),
                previewProjectId: state.project.id,
                ...(moduleId ? { moduleId } : {}),
                ...(modulePath ? { modulePath } : {}),
              },
            },
          }
        : anchor
      const res = await apiCreateAnnotation(state.project.id, {
        anchor: enrichedAnchor,
        presetId,
        comment,
        metadata: enrichedMetadata,
      })
      if (res?.annotation) {
        upsertAnnotation(res.annotation)
      }
      callbacks.onAnnotationCreated?.({ ...res, previewContext: previewCtx })
      return res
    },
    updateAnnotation: async (annotationId, patch) => {
      if (!state.project) throw new Error('请先进入项目')
      const res = await apiUpdateAnnotation(state.project.id, annotationId, patch)
      if (res?.annotation) {
        upsertAnnotation(res.annotation)
      }
      return res
    },
    saveDraftFile: async ({ fileId, content, expectedSha256 }) => {
      if (!state.project) throw new Error('请先进入项目再保存草稿')
      const targetId = fileId || ctx.file.id
      const res = await apiSaveDraftFile(state.project.id, targetId, {
        content,
        expectedSha256,
        createWorkingCopy: true,
      })
      const savedNorm = normalizeCanvasFile(res.file, 'project')
      invalidateBufferCache([targetId, savedNorm.id])
      const nextFiles = state.files.filter((f) => f.id !== savedNorm.id)
      nextFiles.push(res.file)
      state.files = nextFiles
      state.catalog = buildFileCatalog(state.files, state.events, state.sharedSpaces)

      state.activeFile = savedNorm
      ctx.file = savedNorm
      const headerInfo = refreshHeaderInPlace(savedNorm)
      if (headerInfo) {
        ctx.versions = headerInfo.versions
        ctx.currentVersionLabel = headerInfo.currentVersionLabel
        ctx.previousVersionFile = headerInfo.previousVersionEntry?.file || null
        ctx.previousVersionLabel = headerInfo.previousVersionEntry?.versionLabel || null
        ctx.nextVersionFile = headerInfo.nextVersionEntry?.file || null
        ctx.nextVersionLabel = headerInfo.nextVersionEntry?.versionLabel || null
      }
      callbacks.onOpenStateChange?.(state.isOpen, state.activeFile)
      callbacks.onDraftSaved?.(res, target)
      return { ...res, file: savedNorm, headerInfo }
    },
    onAnnotationClick: (annotation) => {
      callbacks.onFocusTimelineEvent?.(annotation?.resolutionSeq || annotation?.eventSeq, annotation)
    },
    quoteToChat: ({ fileId, filename, sectionTitle, selectedText, moduleId, modulePath }) => {
      const resolvedMod =
        !moduleId && isMasterDocAvailable(state.activeMasterDoc)
          ? resolveMasterDocModuleForHeading({
              sourceMap: state.activeMasterDoc?.sourceMap,
              sectionTitle,
            })
          : null
      const finalModuleId = moduleId || resolvedMod?.moduleId || undefined
      const finalModulePath = modulePath || resolvedMod?.path || undefined
      callbacks.onQuoteToChat?.({
        fileId: fileId || target.id,
        filename: filename || target.filename,
        sectionTitle: sectionTitle || '',
        selectedText: String(selectedText || '').trim(),
        spaceScope: targetScope,
        previewProjectId: state.project?.id || null,
        previewProjectTitle: state.project?.title || '',
        ...(finalModuleId ? { moduleId: finalModuleId } : {}),
        ...(finalModulePath ? { modulePath: finalModulePath } : {}),
      })
      if (window.innerWidth < 1024) {
        void close()
      }
    },
  }
  return ctx
}

export function mountVirtualMasterDoc({
  bodyHost,
  actionsSlot,
  target,
  docPayload,
  ctx,
  state,
  compileMasterDoc,
  callbacks,
  close,
}) {
  return mountLinkedMasterDocView(bodyHost, {
    project: state.project,
    masterDoc: docPayload,
    toolbarActionsEl: actionsSlot,
    annotations: state.annotations,
    annotationPresets: state.annotationPresets,
    onShowToast: (msg, tone) => callbacks.onShowToast?.(msg, tone),
    onCompileDocx: async ({ projectId: pid, manifestPath }) => {
      const targetPid = pid || state.project?.id
      if (!targetPid) throw new Error('请先选择工程')
      const compileFn =
        typeof compileMasterDoc === 'function'
          ? compileMasterDoc
          : apiCompileProjectMasterDoc
      const compiled = await compileFn(targetPid, { manifestPath })
      triggerBlobDownload(compiled.blob, compiled.filename)
      callbacks.onShowToast?.(`已编译并导出 Word：${compiled.filename}`, 'ok', 3400)
      return compiled
    },
    onDiscussSection: ({ previewProjectId, previewProjectTitle, moduleId, path: modPath, sectionTitle, filename }) => {
      callbacks.onQuoteToChat?.({
        fileId: resolveAnnotationTargetIdForMasterDoc(state, modPath),
        filename: filename || target.filename,
        sectionTitle: sectionTitle || '',
        selectedText: '',
        spaceScope: 'project',
        previewProjectId: previewProjectId || state.project?.id || null,
        previewProjectTitle: previewProjectTitle || state.project?.title || '',
        ...(moduleId ? { moduleId } : {}),
        ...(modPath ? { modulePath: modPath } : {}),
      })
      if (typeof window !== 'undefined' && window.innerWidth < 1024) {
        void close()
      }
    },
    onAnnotateSection: async ({ preset, moduleId, sectionTitle, path: modPath, exact }) => {
      const targetId = resolveAnnotationTargetIdForMasterDoc(state, modPath)
      const res = await ctx.createAnnotation({
        anchor: {
          targetKind: 'file',
          targetId,
          ...(docPayload.version ? { version: docPayload.version } : {}),
          locator: {
            kind: 'text_quote',
            exact: exact || sectionTitle || docPayload.title || '章节标记',
            sectionTitle: sectionTitle || '',
            custom: {
              previewProjectId: state.project?.id || null,
              ...(moduleId ? { moduleId } : {}),
              ...(modPath ? { modulePath: modPath } : {}),
            },
          },
        },
        presetId: preset?.id || 'revise',
        metadata: {
          previewProjectId: state.project?.id || null,
          ...(moduleId ? { moduleId } : {}),
          ...(modPath ? { modulePath: modPath } : {}),
          sectionTitle: sectionTitle || '',
        },
      })
      callbacks.onShowToast?.(`已标记「${sectionTitle || preset?.label || '章节'}」并附带工程定位`)
      return res
    },
  })
}
