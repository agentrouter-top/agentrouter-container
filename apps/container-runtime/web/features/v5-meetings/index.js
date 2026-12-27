// XuZhang V5 Meeting Capture & Audio Ingest Orchestrator (`web/features/v5-meetings/index.js`).
// Mirrors `v5-artifacts/index.js`: mounts headless session controller + subtraction-refined `M3-B` UI,
// listens to SSE window events, syncs active project context, and opens archived transcripts in canvas.

import { getPreviewProject, getPreviewProjectId, state } from '../../modules/state.js'
import { dispatchWindowEvent, resolveDoc, resolveWin } from '../v5-extras/dom-utils.js'
import * as meetingsApi from './api-meetings.js'
import { createMeetingSessionController } from './meeting-session-controller.js'
import { createMeetingUiController } from './meeting-ui.js'

export * as meetingsApi from './api-meetings.js'
export { createMeetingAudioEngine, computeSha256Hex } from './meeting-audio-engine.js'
export { createMeetingIdbSpool, concatWavBlobsForRescue } from './meeting-idb-spool.js'
export {
  createMeetingSessionController,
  formatMeetingDuration,
  mapMeetingErrorMessage,
} from './meeting-session-controller.js'
export { createMeetingUiController } from './meeting-ui.js'

export function createV5MeetingsController(ctx = {}, opts = {}) {
  const docOverride = opts.doc || null
  const winOverride = opts.win || null
  const fetchImpl = opts.fetchImpl || null
  const getWin = () => resolveWin(winOverride)
  const getDoc = () => resolveDoc(docOverride)

  let mounted = false
  let destroyed = false

  function emitToast(msg, tone = 'info') {
    if (typeof opts.onShowToast === 'function') opts.onShowToast(msg, tone)
    else if (typeof ctx?.showToast === 'function') ctx.showToast(msg, tone)
  }

  function resolveProjectId() {
    return getPreviewProjectId(state) || getPreviewProject(state)?.id || ''
  }

  function resolveProjectTitle(pid = '') {
    const p = getPreviewProject(state)
    if (p && (!pid || p.id === pid)) return String(p.title || p.name || '').trim()
    const match = Array.isArray(state.projects) ? state.projects.find((item) => item?.id === pid) : null
    return String(match?.title || match?.name || '').trim()
  }

  const sessionCtrl = createMeetingSessionController({
    win: getWin(),
    doc: getDoc(),
    api: opts.api || meetingsApi,
    fetchImpl,
    indexedDB: opts.indexedDB,
    audioEngineFactory: opts.audioEngineFactory,
    spoolFactory: opts.spoolFactory,
    onToast: emitToast,
    onFinalized: (info) => {
      void ctx.refreshActiveProjectMeta?.({ syncEvents: true })
      dispatchWindowEvent('xuzhang:meeting-ui-finalized', info, getWin())
    },
    onHandoff: () => {
      void ctx.refreshActiveProjectMeta?.({ syncEvents: true })
    },
  })

  const uiCtrl = createMeetingUiController({
    sessionCtrl,
    doc: docOverride,
    win: winOverride,
    onReturnToProject: (pid) => {
      if (!pid) return
      void ctx.switchPreviewSpace?.('repo', { projectId: pid })
    },
    onOpenTranscriptFile: async (info) => {
      const pid = info?.projectId || resolveProjectId()
      if (!pid || !info?.transcriptFileId) return
      if (state.activeSpace !== 'repo' || resolveProjectId() !== pid) {
        await ctx.switchPreviewSpace?.('repo', { projectId: pid })
      }
      dispatchWindowEvent(
        'xuzhang:canvas-focus',
        {
          focusId: `mtg_${Date.now()}`,
          projectId: pid,
          view: 'doc',
          fileId: info.transcriptFileId,
          path: info.transcriptPath || null,
          issuedAt: new Date().toISOString(),
        },
        getWin(),
      )
    },
  })

  function onSessionUpdatedEvt(evt) {
    if (evt?.detail) sessionCtrl.handleSseSessionUpdated(evt.detail)
  }

  function onChunkTranscribedEvt(evt) {
    if (evt?.detail) sessionCtrl.handleSseChunkTranscribed(evt.detail)
  }

  function onSessionFinalizedEvt(evt) {
    if (evt?.detail) sessionCtrl.handleSseSessionFinalized(evt.detail)
  }

  function onWorkspaceSyncEvt(evt) {
    const kind = evt?.detail?.kind
    if (
      kind === 'turn_trace' ||
      kind === 'process_event' ||
      kind === 'background_tasks' ||
      kind === 'studio_status' ||
      kind === 'coordinator_receipt' ||
      kind === 'text'
    ) {
      return
    }
    sync()
  }

  function sync() {
    if (destroyed) return
    const pid = resolveProjectId()
    if (state.activeSpace === 'repo' && pid) {
      sessionCtrl.setProject(pid, resolveProjectTitle(pid))
    }
    uiCtrl.sync()
  }

  function mount() {
    if (mounted) return controller
    mounted = true
    const w = getWin()
    w?.addEventListener?.('xuzhang:meeting-session-updated', onSessionUpdatedEvt)
    w?.addEventListener?.('xuzhang:meeting-chunk-transcribed', onChunkTranscribedEvt)
    w?.addEventListener?.('xuzhang:meeting-session-finalized', onSessionFinalizedEvt)
    w?.addEventListener?.('xuzhang:preview-space-change', onWorkspaceSyncEvt)
    w?.addEventListener?.('xuzhang:v5-state-sync', onWorkspaceSyncEvt)
    sync()
    return controller
  }

  function destroy() {
    if (destroyed) return
    destroyed = true
    mounted = false
    const w = getWin()
    w?.removeEventListener?.('xuzhang:meeting-session-updated', onSessionUpdatedEvt)
    w?.removeEventListener?.('xuzhang:meeting-chunk-transcribed', onChunkTranscribedEvt)
    w?.removeEventListener?.('xuzhang:meeting-session-finalized', onSessionFinalizedEvt)
    w?.removeEventListener?.('xuzhang:preview-space-change', onWorkspaceSyncEvt)
    w?.removeEventListener?.('xuzhang:v5-state-sync', onWorkspaceSyncEvt)
    uiCtrl.destroy()
    sessionCtrl.destroy()
  }

  const controller = {
    mount,
    destroy,
    sync,
    sessionCtrl,
    uiCtrl,
    openLauncher: (tab = 'live') => sessionCtrl.openLauncher(tab),
    getSnapshot: () => sessionCtrl.getSnapshot(),
  }

  const w = getWin()
  if (w && opts.exposeGlobal !== false) {
    w.__v5Meetings = controller
  }

  return controller
}

export function bootstrapV5Meetings(ctx = {}, opts = {}) {
  const controller = createV5MeetingsController(ctx, opts)
  controller.mount()
  return controller
}
