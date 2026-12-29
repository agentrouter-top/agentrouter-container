// State-to-DOM Synchronization Cycle for V5 Stream & Bottom Dock (`v5-stream`).

import {
  getChatProjectId,
  getQueuedMessagesForProject,
  isManualReleaseProject,
} from '../../modules/state.js'
import {
  deriveActiveTurnStats,
  deriveHeartbeatMessage,
  deriveHeartbeatStartTime,
  findLatestCustomerTurn,
  isManualReleaseWaiting,
} from './stream-turn-state.js'
import { deriveTurnHealthState } from './stream-turn-health.js'

export function createStreamSyncLoop({
  state,
  nowFn,
  layer2Mount,
  manualReleaseWhisperEl,
  islandHeader,
  s2dStream,
  heartbeat,
  q3Queue,
  r1Rating,
  composerCluster,
  submitCtrl,
  ratingCtrl,
  a3Sync,
  getFailedMessages,
  getActiveRatingHint,
  isEngineRunning,
  isComposerDisabled,
  isUserStopped,
  clearStoppedLatch,
  drainNextQueuedMessage,
}) {
  let wasRunning = false
  let activeTurnStartedAtIso = null
  let lastCustomerTurnSeq = -1
  let lastProjectId = getChatProjectId(state)

  return function syncFromState({ skipDrain = false } = {}) {
    a3Sync.cancelPendingStateSync()
    const pid = getChatProjectId(state)
    let switchedProject = false
    if (pid !== lastProjectId) {
      composerCluster.handleProjectSwitchCleanup(lastProjectId)
      lastProjectId = pid
      switchedProject = true
      clearStoppedLatch()
      wasRunning = false
      activeTurnStartedAtIso = null
      lastCustomerTurnSeq = -1
    }

    const latestCustomer = findLatestCustomerTurn(state.events)
    if (latestCustomer.seq !== lastCustomerTurnSeq) {
      lastCustomerTurnSeq = latestCustomer.seq
      activeTurnStartedAtIso = null
    }

    const running = isEngineRunning()
    if (running && (!activeTurnStartedAtIso || !wasRunning)) {
      const candidate = deriveHeartbeatStartTime(state)
      activeTurnStartedAtIso =
        candidate && Number.isFinite(Date.parse(candidate)) ? candidate : new Date(nowFn()).toISOString()
    } else if (!running) {
      activeTurnStartedAtIso = null
    }

    const queued = getQueuedMessagesForProject(pid, state.queuedMessages)
    const manualReleaseWaiting = isManualReleaseWaiting(state)
    const activeStats = running ? deriveActiveTurnStats(state) : null
    const heartbeatMessage = deriveHeartbeatMessage(state, activeStats)
    const turnStartMs =
      activeTurnStartedAtIso && Number.isFinite(Date.parse(activeTurnStartedAtIso))
        ? Date.parse(activeTurnStartedAtIso)
        : null
    const turnHealth = running
      ? deriveTurnHealthState(state, { nowMs: nowFn(), turnStartedAtMs: turnStartMs })
      : null
    const projectTitle = String(state.activeProject?.title || state.chatProject?.title || '').trim()

    islandHeader.sync({
      events: state.events,
      sseConnectionState: state.sseConnectionState,
      running,
      queuedCount: queued.length,
      manualReleaseWaiting,
    })

    if (!state.sseCatchingUp) {
      s2dStream?.sync({
        projectId: pid,
        projectTitle,
        events: state.events,
        processRowsById: state.s2dProcessRowsById,
        processRowOrder: state.s2dProcessRowOrder,
        turnTracesById: state.s2dTurnTracesById,
        failedMessages: getFailedMessages(),
        isRunning: running,
        turnStartedAt: activeTurnStartedAtIso,
        activeStats,
        activeHeadline: heartbeatMessage,
        turnHealth,
      })
    }

    heartbeat?.update({
      running,
      message: heartbeatMessage,
      startedAt: activeTurnStartedAtIso,
      lastServerHeartbeatAtMs: turnHealth?.lastServerHeartbeatAtMs ?? null,
      executorOnline: turnHealth ? turnHealth.executorOnline !== false : true,
      stalled: Boolean(turnHealth?.isStalled),
      stallNotice: turnHealth?.noticeText || '',
    })
    if (manualReleaseWhisperEl) manualReleaseWhisperEl.classList.toggle('is-collapsed', !manualReleaseWaiting)
    q3Queue?.render(queued, { visible: queued.length > 0 })
    r1Rating?.syncVisibilityContext({ isRunning: running, queuedCount: queued.length })

    if (layer2Mount) {
      const hasAnyLayer2 =
        running || manualReleaseWaiting || queued.length > 0 || (r1Rating && r1Rating.getPhase() !== 'hidden')
      layer2Mount.classList.toggle('is-quiet', !hasAnyLayer2)
    }

    const { c3Composer, chatModeControl } = composerCluster
    const activeCollaborationMode = submitCtrl.getActiveCollaborationMode()
    const composerDisabled = isComposerDisabled()
    const ratingHint = getActiveRatingHint()

    c3Composer?.update({
      running,
      disabled: composerDisabled,
      voiceEnabled: Boolean(state.me?.voiceTranscribeEnabled && pid),
      placeholder: ratingHint.active ? ratingHint.placeholder : null,
      followup: Boolean(ratingHint.followup),
      files: state.composerPendingFiles || [],
      quote: state.activeQuote || null,
      collaborationMode: activeCollaborationMode,
    })
    chatModeControl?.update({
      mode: activeCollaborationMode,
      disabled: composerDisabled || !pid,
      saving: submitCtrl.isSavingCollaborationMode(),
      visible: Boolean(pid) && (!c3Composer || c3Composer.getTone() === 'project'),
    })

    if (switchedProject) composerCluster.restoreDraftForProject(pid)
    a3Sync.syncA3Console()

    const justSettled = wasRunning && !running
    wasRunning = running
    if (justSettled && !isUserStopped()) {
      if (!skipDrain && queued.length > 0) {
        void drainNextQueuedMessage()
      } else if (queued.length === 0) {
        ratingCtrl.maybeTriggerOnMilestoneSettle({
          projectId: pid,
          activeProject: state.activeProject,
          events: state.events,
          composerDisabled,
          manualRelease: isManualReleaseProject(state.activeProject),
        })
      }
    }
  }
}
