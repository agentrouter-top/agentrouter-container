// XuZhang V5 FE-4 Orchestrator (`web/features/v5-stream/index.js`).
// Thin composition layer coordinating SSE whisper, S2-D stream, Heartbeat/Q3/R1 Layer 2,
// C3 Composer + zero-loss per-project draft persistence, Chat-First mode, Slash Palette, and A3 Console.

import * as api from '../../modules/api.js'
import {
  getChatProjectId,
  hydrateQueuedMessages,
  isManualReleaseProject,
  isProjectClosed,
  isProjectQuotaBlocked,
  state,
} from '../../modules/state.js'
import {
  C3_DRAFT_DEBOUNCE_MS,
  C3_DRAFT_MAX_BYTES,
  C3_DRAFT_MAX_PROJECTS,
  C3_DRAFT_RESTORED_CUE,
  C3_DRAFT_STORAGE_KEY,
  createC3DraftStore,
} from './c3-draft-store.js'
import { getDocument } from './dom-svg.js'
import { createStreamA3AndSync } from './stream-a3-sync.js'
import { createStreamComposerCluster } from './stream-composer-wiring.js'
import { createStreamIslandHeader } from './stream-island-header.js'
import { createStreamCoreSurfaces, mountV5StreamDockWithFactory } from './stream-mount-adapter.js'
import { createStreamQueueController } from './stream-queue-controller.js'
import { createStreamRatingController } from './stream-rating-controller.js'
import { createStreamSubmitController } from './stream-submit-controller.js'
import { createStreamSyncLoop } from './stream-sync-loop.js'
import {
  MANUAL_RELEASE_WAIT_TEXT,
  R1_AUTO_COOLDOWN_MS,
  R1_COOLDOWN_STORAGE_KEY,
  RATED_MILESTONE_STORAGE_KEY,
  hasRunningProcessRow,
  isManualReleaseWaiting,
  isStudioStatusFrontdeskRunning,
  resolveDeliveryMilestoneKey,
} from './stream-turn-state.js'
import { STALL_THRESHOLD_MS, deriveTurnHealthState } from './stream-turn-health.js'

export {
  C3_DRAFT_DEBOUNCE_MS,
  C3_DRAFT_MAX_BYTES,
  C3_DRAFT_MAX_PROJECTS,
  C3_DRAFT_RESTORED_CUE,
  C3_DRAFT_STORAGE_KEY,
  MANUAL_RELEASE_WAIT_TEXT,
  R1_AUTO_COOLDOWN_MS,
  R1_COOLDOWN_STORAGE_KEY,
  RATED_MILESTONE_STORAGE_KEY,
  STALL_THRESHOLD_MS,
  resolveDeliveryMilestoneKey,
}

export function createV5StreamDock({
  rootEl = null,
  sseMountEl = null,
  streamMountEl = null,
  layer2MountEl = null,
  composerMountEl = null,
  consoleMountEl = null,
  doc,
  win = typeof window !== 'undefined' ? window : null,
  storageOverride = undefined,
  submitRating = (payload) => api.submitExperienceRating(payload),
  transcribeVoice = (projectId, blob, opts) => api.transcribeProjectVoice(projectId, blob, opts),
  updateCollaborationMode = (projectId, mode) => api.updateProjectCollaborationMode(projectId, mode),
  onVoiceNotice = null,
  onSend = null,
  onSendMessage = null,
  onRespondCard = null,
  onSteerQueued = null,
  onStopGeneration = null,
  onFilesPicked = null,
  onRemoveFile = null,
  onCaptureClick = null,
  onLowRatingSubmitted = null,
  onCanvasFocus = null,
  onOpenFileDrawer = null,
  onQuoteMessage = null,
  onReloadForUpdate = null,
  onShowToast = null,
  fetchImpl = null,
  fetchFileLines = null,
  getIsSending = () => false,
  getFailedMessages = () => [],
  nowFn = () => Date.now(),
  recoveredCollapseMs,
  thanksCollapseMs,
  brailleTickMs,
  tipRotateMs,
  draftDebounceMs,
  draftWhisperMs,
} = {}) {
  const d = getDocument(doc)
  if (!d) return null

  const root = rootEl || d.getElementById?.('v5-stream-root') || null
  const sseMount = sseMountEl || d.getElementById?.('v5-sse-whisper-mount') || null
  const streamMount = streamMountEl || d.getElementById?.('v5-s2d-stream-mount') || null
  const layer2Mount = layer2MountEl || d.getElementById?.('v5-dock-layer2-mount') || null
  const composerMount = composerMountEl || d.getElementById?.('v5-c3-composer-mount') || null
  const consoleMount = consoleMountEl || d.getElementById?.('v5-a3-console-mount') || null
  if (!sseMount && !streamMount && !layer2Mount && !composerMount && !consoleMount) return null

  if (root) root.classList.add('v5-stream-root')
  if (layer2Mount) {
    layer2Mount.classList.add('v5-dock-layer2-host')
    layer2Mount.replaceChildren()
  }

  const islandHeader = createStreamIslandHeader({ root, doc: d })
  let userStoppedTurn = false
  let activeRatingHint = { active: false, phase: 'hidden', placeholder: null, followup: false }
  let composerCluster = null
  let syncFromState = () => {}

  const resolveStorage = () => {
    if (storageOverride !== undefined) return storageOverride
    try { return typeof localStorage !== 'undefined' ? localStorage : null } catch { return null }
  }
  const isComposerDisabled = () => {
    const proj = state.activeProject
    return Boolean(proj && (proj.purgedAt || isProjectClosed(proj) || isProjectQuotaBlocked(proj)))
  }
  const isFrontdeskActiveRaw = () => {
    if (state.sseCatchingUp || isManualReleaseProject(state.activeProject) || isComposerDisabled()) return false
    return Boolean(
      getIsSending() ||
        state.awaitingFrontdesk ||
        isStudioStatusFrontdeskRunning(state) ||
        hasRunningProcessRow(state.s2dProcessRowsById, state.s2dTurnTracesById, state),
    )
  }
  const isEngineRunning = () => !userStoppedTurn && !state.sseCatchingUp && isFrontdeskActiveRaw()

  const draftStore = createC3DraftStore({
    resolveStorage,
    doc: d,
    win,
    nowFn,
    onShowToast,
    ...(draftDebounceMs !== undefined ? { debounceMs: draftDebounceMs } : {}),
    ...(draftWhisperMs !== undefined ? { whisperMs: draftWhisperMs } : {}),
  })

  const a3Sync = createStreamA3AndSync({
    win,
    doc: d,
    streamMount,
    consoleMount,
    state,
    nowFn,
    getComposer: () => composerCluster?.c3Composer || null,
    isUserStopped: () => userStoppedTurn,
    clearStoppedLatch: () => { userStoppedTurn = false },
    isFrontdeskActiveRaw,
    isEngineRunning,
    syncIslandHeader: (opts) =>
      islandHeader.sync({ events: state.events, sseConnectionState: state.sseConnectionState, ...opts }),
    onCanvasFocus,
    onOpenFileDrawer,
    onQuoteMessage,
    syncFromState: (opts) => syncFromState(opts),
  })

  const { sseBar, s2dStream, heartbeat, manualReleaseWhisperEl } = createStreamCoreSurfaces({
    root, sseMount, streamMount, layer2Mount, doc: d, win, storageOverride, fetchImpl, fetchFileLines,
    onShowToast, nowFn, onReloadForUpdate, recoveredCollapseMs, brailleTickMs, tipRotateMs,
    emitCanvasFocus: a3Sync.emitCanvasFocus,
    emitOpenFileDrawer: a3Sync.emitOpenFileDrawer,
    emitQuoteMessage: a3Sync.emitQuoteMessage,
    onRespondCard, onSendMessage,
    isEngineRunning, clearStoppedLatch: () => { userStoppedTurn = false },
    syncFromState: (opts) => syncFromState(opts),
  })

  const { q3Queue, drainNextQueuedMessage } = createStreamQueueController({
    layer2Mount, doc: d, storageOverride, state,
    getProjectId: () => getChatProjectId(state),
    isEngineRunning,
    isUserStopped: () => userStoppedTurn,
    clearStoppedLatch: () => { userStoppedTurn = false },
    onSteerQueued, onSendMessage,
    onEditInComposer: (body) => {
      composerCluster?.c3Composer?.setValue(body, { focus: true })
      const legacyInput = d.getElementById?.('chat-input')
      if (legacyInput) legacyInput.value = body
      draftStore.scheduleSave(getChatProjectId(state), body, composerCluster?.c3Composer?.getTone?.() || 'project')
    },
    syncFromState: (opts) => syncFromState(opts),
  })

  const ratingCtrl = createStreamRatingController({
    layer2Mount, doc: d, win, resolveStorage, submitRating, nowFn, thanksCollapseMs,
    getProjectId: () => getChatProjectId(state),
    canNotifyFrontdeskOnLowRating: () =>
      !isManualReleaseProject(state.activeProject) && !isComposerDisabled() && !isEngineRunning(),
    onLowRatingSubmitted,
    onComposerHintChange: (hint) => {
      activeRatingHint = hint
      composerCluster?.c3Composer?.update({ placeholder: hint.placeholder ?? null, followup: false })
    },
    onClearComposer: () => {
      composerCluster?.c3Composer?.setValue('')
      const legacyInput = d.getElementById?.('chat-input')
      if (legacyInput) legacyInput.value = ''
    },
  })
  const { r1Rating } = ratingCtrl

  const isTurnStalled = () => {
    if (!isEngineRunning()) return false
    if (s2dStream?.isLiveAnchorStalled?.() || heartbeat?.isStalled?.()) return true
    return deriveTurnHealthState(state, { nowMs: nowFn() }).isStalled
  }

  const submitCtrl = createStreamSubmitController({
    doc: d, win, state, storageOverride, nowFn, composerMount,
    getComposer: () => composerCluster?.c3Composer || null,
    getRating: () => r1Rating,
    getSlashPalette: () => composerCluster?.slashPalette || null,
    getDraftStore: () => draftStore,
    isEngineRunning, isTurnStalled, isComposerDisabled,
    setUserStopped: (flag) => { userStoppedTurn = Boolean(flag) },
    onSend, onSendMessage, onStopGeneration, updateCollaborationMode, onShowToast, onFilesPicked,
    syncFromState: (opts) => syncFromState(opts),
  })

  composerCluster = createStreamComposerCluster({
    composerMount, doc: d, win, state, draftStore, submitCtrl, r1Rating,
    transcribeVoice, onVoiceNotice, onCaptureClick, onFilesPicked, onRemoveFile,
    isComposerDisabled, syncFromState: (opts) => syncFromState(opts),
  })

  syncFromState = createStreamSyncLoop({
    state, nowFn, layer2Mount, manualReleaseWhisperEl, islandHeader,
    s2dStream, heartbeat, q3Queue, r1Rating, composerCluster, submitCtrl, ratingCtrl, a3Sync,
    getFailedMessages, getActiveRatingHint: () => activeRatingHint,
    isEngineRunning, isComposerDisabled,
    isUserStopped: () => userStoppedTurn,
    clearStoppedLatch: () => { userStoppedTurn = false },
    drainNextQueuedMessage,
  })

  hydrateQueuedMessages(storageOverride, state)
  syncFromState({ skipDrain: true })
  composerCluster.restoreDraftForProject(getChatProjectId(state))

  function destroy() {
    draftStore.destroy()
    a3Sync.destroy()
    islandHeader.destroy()
    sseBar?.destroy()
    s2dStream?.destroy()
    heartbeat?.destroy()
    q3Queue?.destroy()
    r1Rating?.destroy()
    submitCtrl.regionCapture?.destroy()
    composerCluster.slashPalette?.destroy()
    composerCluster.chatModeControl?.destroy()
    composerCluster.c3Composer?.destroy()
  }

  const instance = {
    sseBar, s2dStream, heartbeat, manualReleaseWhisperEl, q3Queue, r1Rating,
    regionCapture: submitCtrl.regionCapture,
    slashPalette: composerCluster.slashPalette,
    chatModeControl: composerCluster.chatModeControl,
    c3Composer: composerCluster.c3Composer,
    a3Console: a3Sync.a3Console,
    draftStore,
    syncFromState,
    setCollaborationMode: (nextMode, opts) => submitCtrl.handleCollaborationModeChange(nextMode, opts),
    drainNextQueuedMessage,
    handleComposerSubmit: submitCtrl.handleComposerSubmit,
    handleStopRequest: submitCtrl.handleStopRequest,
    showBlockedSlashWhisper: (cmd) => composerCluster.slashPalette?.showBlockedWhisper(cmd),
    setOnCaptureClick: (fn) => composerCluster.c3Composer?.setOnCaptureClick(fn),
    interceptComposerSubmit: (rawText) =>
      r1Rating ? r1Rating.interceptComposerSubmit(rawText) : Promise.resolve({ handled: false, dismissed: false }),
    triggerInlineRating: (detail) => r1Rating?.trigger(detail),
    isEngineRunning,
    isTurnStalled,
    getTurnHealth: () => deriveTurnHealthState(state, { nowMs: nowFn() }),
    isManualReleaseWaiting: () => isManualReleaseWaiting(state),
    markStoppedLatch: () => { userStoppedTurn = true },
    clearStoppedLatch: () => { userStoppedTurn = false },
    destroy,
  }

  if (win) win.__v5Stream = instance
  return instance
}

export function mountV5StreamDock(ctx, opts = {}) {
  return mountV5StreamDockWithFactory(createV5StreamDock, ctx, opts)
}
