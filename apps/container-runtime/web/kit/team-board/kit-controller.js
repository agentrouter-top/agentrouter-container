// Stateful Team Board Kit controller with visibility-aware liveness ticking
// and idempotent post-destroy lifecycle cleanup.

import { mountV5SwarmHybridBoard } from '../../features/v5-swarm/index.js'
import {
  DEFAULT_STALE_WARN_MS,
  renderLiveActivityTrace,
  tickLiveActivityElapsed,
} from '../elements/activity-trace.js'
import { MAX_BOARD_POSTS, MAX_INGESTED_EVENTS } from './constants-and-labels.js'
import { renderTeamBoardDrawer } from './drawer-renderer.js'
import { deriveTeamBoardModel } from './model-deriver.js'
import { renderCollaborationModePill, renderTeamBoardTicker } from './ticker-and-pill.js'

function isDocumentHidden() {
  return typeof document !== 'undefined' && Boolean(document.hidden)
}

export function createTeamBoardKit({
  tickerEl = null,
  drawerHostEl = null,
  activityTraceEl = null,
  modePillEl = null,
  hybridMountEl = null,
  hybridRootEl = null,
  commerceKit = null,
  openBillingModal = null,
  staleThresholdMs = DEFAULT_STALE_WARN_MS,
  onModeChange,
  onEntitlementBlocked,
  onJumpDoc = null,
} = {}) {
  let isDrawerOpen = false
  let isActivityExpanded = false
  let activeFilter = 'all'
  let selectedMode = 'teamwork'
  let currentEvents = []
  let currentStudioStatus = null
  let currentBoardPosts = []
  let currentBoardSnapshot = null
  let currentDefinition = null
  let currentState = null
  let currentCommerceKit = commerceKit
  let modePillVisible = true
  let modePillDisabled = false
  let lastModel = deriveTeamBoardModel()
  let livenessTickTimer = null
  let livenessDesired = false
  let destroyed = false

  const hasDomLookup =
    typeof document !== 'undefined' && typeof document.getElementById === 'function'
  const resolvedHybridMount =
    hybridMountEl || (hasDomLookup ? document.getElementById('v5-swarm-board-mount') : null)
  const resolvedHybridRoot =
    hybridRootEl || (hasDomLookup ? document.getElementById('v5-swarm-root') : null)
  const hybridBoard = resolvedHybridMount
    ? mountV5SwarmHybridBoard({
        mountEl: resolvedHybridMount,
        rootEl: resolvedHybridRoot,
        onJumpDoc,
        forceNew: Boolean(hybridMountEl),
      })
    : null

  const stopLivenessTick = () => {
    if (livenessTickTimer) {
      clearInterval(livenessTickTimer)
      livenessTickTimer = null
    }
  }

  const syncLivenessTick = (shouldRun) => {
    livenessDesired = Boolean(shouldRun)
    if (destroyed || !activityTraceEl || !livenessDesired || isDocumentHidden()) {
      stopLivenessTick()
      return
    }
    if (livenessTickTimer) return
    livenessTickTimer = setInterval(() => {
      if (destroyed || isDocumentHidden()) {
        stopLivenessTick()
        return
      }
      tickLiveActivityElapsed(activityTraceEl, { nowMs: Date.now(), staleThresholdMs })
    }, 1000)
    livenessTickTimer.unref?.()
  }

  const handleVisibilityChange = () => {
    if (destroyed) return
    if (isDocumentHidden()) {
      stopLivenessTick()
    } else if (livenessDesired && activityTraceEl) {
      tickLiveActivityElapsed(activityTraceEl, { nowMs: Date.now(), staleThresholdMs })
      syncLivenessTick(true)
    }
  }

  const handleKeyDown = (evt) => {
    if (!destroyed && isDrawerOpen && evt?.key === 'Escape') {
      closeDrawer()
    }
  }

  if (typeof globalThis.addEventListener === 'function') {
    globalThis.addEventListener('keydown', handleKeyDown)
  }
  const boundDoc =
    typeof document !== 'undefined' && typeof document.addEventListener === 'function'
      ? document
      : null
  boundDoc?.addEventListener('visibilitychange', handleVisibilityChange)

  function renderAll() {
    if (destroyed) return lastModel
    lastModel = deriveTeamBoardModel({
      events: currentEvents,
      studioStatus: currentStudioStatus,
      boardPosts: currentBoardPosts,
      boardSnapshot: currentBoardSnapshot,
      definition: currentDefinition,
      collaborationMode: selectedMode,
    })

    if (tickerEl) {
      renderTeamBoardTicker(tickerEl, lastModel, {
        isDrawerOpen,
        onToggleDrawer: () => toggleDrawer(),
      })
    }

    if (activityTraceEl) {
      renderLiveActivityTrace(activityTraceEl, lastModel, {
        expanded: isActivityExpanded,
        nowMs: Date.now(),
        staleThresholdMs,
        onToggleExpand: (next) => {
          isActivityExpanded = Boolean(next)
          renderAll()
        },
      })
      syncLivenessTick(
        lastModel.nonWarnActivitySteps.length > 0 &&
          (lastModel.active || lastModel.hasRunningActivityStep),
      )
    }

    if (drawerHostEl) {
      renderTeamBoardDrawer(drawerHostEl, lastModel, {
        open: isDrawerOpen,
        activeFilter,
        onClose: () => closeDrawer(),
        onSelectFilter: (nextFilter) => {
          activeFilter = nextFilter
          renderAll()
        },
      })
    }

    if (modePillEl) {
      const res = renderCollaborationModePill(modePillEl, {
        state: currentState,
        commerceKit: currentCommerceKit,
        selectedMode,
        disabled: modePillDisabled,
        visible: modePillVisible,
        openBillingModal,
        onChangeMode: (nextMode) => {
          setCollaborationMode(nextMode)
        },
        onEntitlementBlocked: (decision, unlockContext) => {
          onEntitlementBlocked?.(decision, unlockContext)
        },
      })
      if (selectedMode === 'swarm' && !res.swarmAllowed) {
        selectedMode = 'teamwork'
      }
    }

    if (hybridBoard) {
      hybridBoard.sync({ teamBoardModel: lastModel })
    }

    return lastModel
  }

  function openDrawer() {
    if (destroyed || isDrawerOpen) return
    isDrawerOpen = true
    renderAll()
  }

  function closeDrawer() {
    if (destroyed || !isDrawerOpen) return
    isDrawerOpen = false
    renderAll()
  }

  function toggleDrawer() {
    if (destroyed) return
    isDrawerOpen = !isDrawerOpen
    renderAll()
  }

  function setCollaborationMode(nextMode) {
    if (destroyed) return
    const normalized = nextMode === 'swarm' ? 'swarm' : 'teamwork'
    selectedMode = normalized
    renderAll()
    onModeChange?.(selectedMode)
  }

  function sync({
    events,
    studioStatus,
    boardPosts,
    boardSnapshot,
    definition,
    state,
    commerceKit: nextCommerceKit,
    showModePill,
    disableModePill,
  } = {}) {
    if (destroyed) return lastModel
    if (events !== undefined) currentEvents = Array.isArray(events) ? events : []
    if (studioStatus !== undefined) currentStudioStatus = studioStatus
    if (boardPosts !== undefined) currentBoardPosts = Array.isArray(boardPosts) ? boardPosts : []
    if (boardSnapshot !== undefined) currentBoardSnapshot = boardSnapshot
    if (definition !== undefined) currentDefinition = definition
    if (state !== undefined) currentState = state
    if (nextCommerceKit !== undefined) currentCommerceKit = nextCommerceKit
    if (showModePill !== undefined) modePillVisible = Boolean(showModePill)
    if (disableModePill !== undefined) modePillDisabled = Boolean(disableModePill)
    return renderAll()
  }

  function ingestEvent(evt) {
    if (destroyed || !evt || typeof evt !== 'object') return lastModel
    const payload = evt.payload && typeof evt.payload === 'object' ? evt.payload : evt
    if (payload.kind === 'swarm_board_snapshot') {
      currentBoardSnapshot = payload.snapshot || payload
    } else if (payload.kind === 'swarm_board_post') {
      currentBoardPosts = [...currentBoardPosts, evt].slice(-MAX_BOARD_POSTS)
    } else {
      currentEvents = [...currentEvents, evt].slice(-MAX_INGESTED_EVENTS)
    }
    return renderAll()
  }

  function ingestStudioStatus(status) {
    if (destroyed) return lastModel
    currentStudioStatus = status || null
    return renderAll()
  }

  function reset() {
    if (destroyed) return lastModel
    livenessDesired = false
    stopLivenessTick()
    currentEvents = []
    currentStudioStatus = null
    currentBoardPosts = []
    currentBoardSnapshot = null
    isDrawerOpen = false
    isActivityExpanded = false
    activeFilter = 'all'
    hybridBoard?.reset?.()
    return renderAll()
  }

  function destroy() {
    if (destroyed) return
    destroyed = true
    livenessDesired = false
    stopLivenessTick()
    if (typeof globalThis.removeEventListener === 'function') {
      globalThis.removeEventListener('keydown', handleKeyDown)
    }
    boundDoc?.removeEventListener?.('visibilitychange', handleVisibilityChange)
    isDrawerOpen = false
    hybridBoard?.destroy?.()
    tickerEl?.replaceChildren()
    tickerEl?.classList.add('hidden')
    drawerHostEl?.replaceChildren()
    drawerHostEl?.classList.add('hidden')
    activityTraceEl?.replaceChildren()
    activityTraceEl?.classList.add('hidden')
    modePillEl?.replaceChildren()
  }

  return {
    sync,
    ingestEvent,
    ingestStudioStatus,
    openDrawer,
    closeDrawer,
    toggleDrawer,
    getCollaborationMode: () => selectedMode,
    setCollaborationMode,
    getModel: () => lastModel,
    getHybridBoard: () => hybridBoard,
    isDrawerOpen: () => isDrawerOpen,
    reset,
    destroy,
  }
}
