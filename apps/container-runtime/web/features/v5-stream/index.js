// XuZhang V5 FE-4 Orchestrator (`web/features/v5-stream/index.js`).
// Composes all 7 Right-40% Pure-White Stream & Bottom Dock components into the disjoint
// `#v5-stream-root` mount anchors (`v5-sse-whisper-mount`, `v5-s2d-stream-mount`,
// `v5-dock-layer2-mount`, `v5-c3-composer-mount`, `v5-a3-console-mount`) with real persistence,
// real SSE reconnect, real Q3 enqueue/auto-dispatch/steer, real R1 1–5 rating, real Stop/Abort,
// and A3-L1 Swarm-only clickability.

import * as api from '../../modules/api.js'
import {
  enqueueQueuedMessage,
  getChatProjectId,
  getQueuedMessagesForProject,
  hydrateQueuedMessages,
  isProjectClosed,
  isProjectQuotaBlocked,
  removeQueuedMessage,
  setActiveLeftTab,
  setActiveSpace,
  state,
} from '../../modules/state.js'
import { sanitizeCustomerText } from '../../modules/team-ops.js'
import { createA3Console } from './a3-console.js'
import { createC3Composer } from './c3-composer.js'
import { getDocument } from './dom-svg.js'
import { createHeartbeatTips } from './heartbeat-tips.js'
import { createQ3Queue } from './q3-queue.js'
import { createR1InlineRating } from './r1-inline-rating.js'
import { createS2dStream } from './s2d-stream.js'
import { createSseWhisperBar } from './sse-whisper-bar.js'

function collectRunningTraceRows(turnTracesById) {
  const out = []
  if (!turnTracesById || typeof turnTracesById !== 'object') return out
  for (const trace of Object.values(turnTracesById)) {
    if (!trace || !Array.isArray(trace.rows)) continue
    for (const row of trace.rows) {
      if (row && row.status === 'running') out.push(row)
    }
  }
  return out
}

function hasRunningProcessRow(rowsById, turnTracesById) {
  if (collectRunningTraceRows(turnTracesById).length > 0) return true
  if (!rowsById || typeof rowsById !== 'object') return false
  for (const row of Object.values(rowsById)) {
    if (row && row.status === 'running') return true
  }
  return false
}

function deriveHeartbeatMessage(s = state) {
  const runningTraceRows = collectRunningTraceRows(s.s2dTurnTracesById)
  if (runningTraceRows.length > 0) {
    const row = runningTraceRows[runningTraceRows.length - 1]
    const ctx = row.summary || row.target || ''
    if (ctx) return `${row.verb || '正在处理'} · ${ctx}`
    if (row.verb) return `${row.verb}…`
  }
  const order = Array.isArray(s.s2dProcessRowOrder) ? s.s2dProcessRowOrder : []
  for (let i = order.length - 1; i >= 0; i -= 1) {
    const row = s.s2dProcessRowsById?.[order[i]]
    if (row && row.status === 'running') {
      const ctx = row.summary || row.target || ''
      if (ctx) return `${row.verb || '正在处理'} · ${ctx}`
      if (row.verb) return `${row.verb}…`
    }
  }
  if (s.studioStatus?.currentTaskSummary) {
    return String(s.studioStatus.currentTaskSummary)
  }
  return '正在推进当前任务…'
}

function deriveHeartbeatStartTime(s = state) {
  const runningTraceRows = collectRunningTraceRows(s.s2dTurnTracesById)
  for (const row of runningTraceRows) {
    if (row.startedAt) return row.startedAt
  }
  const order = Array.isArray(s.s2dProcessRowOrder) ? s.s2dProcessRowOrder : []
  for (let i = 0; i < order.length; i += 1) {
    const row = s.s2dProcessRowsById?.[order[i]]
    if (row && row.status === 'running' && row.startedAt) {
      return row.startedAt
    }
  }
  return s.coordinatorReceiptState?.startedAt || s.studioStatus?.startedAt || null
}

function dispatchXuZhangEvent(win, name, detail) {
  if (!win || typeof win.dispatchEvent !== 'function') return false
  try {
    const evt =
      typeof CustomEvent === 'function'
        ? new CustomEvent(name, { detail })
        : { type: name, detail }
    return win.dispatchEvent(evt)
  } catch {
    return false
  }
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
  onSendMessage = null,
  onSteerQueued = null,
  onStopGeneration = null,
  onRetryFailed = null,
  onDiscardFailed = null,
  onRetryInterrupted = null,
  onFilesPicked = null,
  onRemoveFile = null,
  onCanvasFocus = null,
  onReloadForUpdate = null,
  getIsSending = () => false,
  getFailedMessages = () => [],
  nowFn = () => Date.now(),
  recoveredCollapseMs,
  thanksCollapseMs,
  brailleTickMs,
  tipRotateMs,
} = {}) {
  const d = getDocument(doc)
  if (!d) return null

  const root = rootEl || d.getElementById?.('v5-stream-root') || null
  const sseMount = sseMountEl || d.getElementById?.('v5-sse-whisper-mount') || null
  const streamMount = streamMountEl || d.getElementById?.('v5-s2d-stream-mount') || null
  const layer2Mount = layer2MountEl || d.getElementById?.('v5-dock-layer2-mount') || null
  const composerMount = composerMountEl || d.getElementById?.('v5-c3-composer-mount') || null
  const consoleMount = consoleMountEl || d.getElementById?.('v5-a3-console-mount') || null

  if (!sseMount && !streamMount && !layer2Mount && !composerMount && !consoleMount) {
    return null
  }

  if (root) {
    root.classList.add('v5-stream-root')
  }
  if (layer2Mount) {
    layer2Mount.classList.add('v5-dock-layer2-host')
    layer2Mount.replaceChildren()
  }

  let wasRunning = false
  let userStoppedTurn = false
  let drainingQueue = false
  let lastProjectId = getChatProjectId(state)
  let lastRatedMilestoneKey = ''
  let activeRatingHint = { active: false, phase: 'hidden', placeholder: null, followup: false }

  function emitCanvasFocus(focusPayload) {
    const projectId = focusPayload?.projectId || getChatProjectId(state)
    const view = focusPayload?.view || (focusPayload?.fileId || focusPayload?.basename ? 'doc' : 'brief')
    const detail = {
      focusId: focusPayload?.focusId || `foc_ui_${nowFn()}`,
      projectId,
      view,
      fileId: focusPayload?.fileId || null,
      path: focusPayload?.path || focusPayload?.basename || null,
      basename: focusPayload?.basename || null,
      section: focusPayload?.section || null,
      page: focusPayload?.page ?? null,
      issuedAt: new Date(nowFn()).toISOString(),
    }
    if (view === 'personal') {
      setActiveSpace('personal', state)
    } else {
      setActiveSpace('repo', state)
      setActiveLeftTab(view, state)
    }
    dispatchXuZhangEvent(win, 'xuzhang:canvas-focus', detail)
    onCanvasFocus?.(detail)
    a3Console?.setSwarmActive(state.activeSpace === 'repo' && state.activeLeftTab === 'swarm')
  }

  function isEngineRunning() {
    if (userStoppedTurn) return false
    return Boolean(
      getIsSending() ||
        state.awaitingFrontdesk ||
        state.studioStatus?.state === 'running' ||
        hasRunningProcessRow(state.s2dProcessRowsById, state.s2dTurnTracesById),
    )
  }

  function isComposerDisabled() {
    const proj = state.activeProject
    if (!proj) return false
    return Boolean(proj.purgedAt || isProjectClosed(proj) || isProjectQuotaBlocked(proj))
  }

  // 1. Whisper SSE Reconnect Bar + Porcelain Version-Update Whisper
  const sseBar = sseMount
    ? createSseWhisperBar({
        mountEl: sseMount,
        doc: d,
        win,
        onReconnectNow: () => state.closeSse?.reconnectNow?.(),
        onReloadForUpdate:
          typeof onReloadForUpdate === 'function'
            ? onReloadForUpdate
            : () => win?.location?.reload?.(),
        ...(recoveredCollapseMs !== undefined ? { recoveredCollapseMs } : {}),
      })
    : null
  if (
    sseBar &&
    state.availableUpdateBuildHash &&
    state.availableUpdateBuildHash !== state.runtimeBuildHash
  ) {
    sseBar.showUpdateAvailable({
      currentBuildHash: state.runtimeBuildHash,
      latestBuildHash: state.availableUpdateBuildHash,
    })
  }

  // 2. S2-D Pure-White Zero-Box Stream
  const s2dStream = streamMount
    ? createS2dStream({
        mountEl: streamMount,
        doc: d,
        nowFn,
        sanitizeAgentText: (raw) =>
          sanitizeCustomerText(raw, {
            definition: state.definition,
            stripMdExt: true,
          }),
        onCanvasFocus: (focusDetail) => emitCanvasFocus(focusDetail),
        onRetryRow: (row) => {
          userStoppedTurn = false
          if (row.retryLocalId) {
            onRetryFailed?.(row.retryLocalId)
          } else {
            onRetryInterrupted?.(row)
          }
        },
        onDiscardFailed: (row) => {
          if (row.retryLocalId) {
            onDiscardFailed?.(row.retryLocalId)
          }
        },
      })
    : null

  // 3. Layer 2a: Live 85ms Braille Heartbeat + T1 4.6s GPU Rotating Tips
  const heartbeat = layer2Mount
    ? createHeartbeatTips({
        mountEl: layer2Mount,
        doc: d,
        nowFn,
        ...(brailleTickMs !== undefined ? { brailleTickMs } : {}),
        ...(tipRotateMs !== undefined ? { tipRotateMs } : {}),
      })
    : null

  // 4. Layer 2b: Q3 Persistent Message Queue (3 unmistakable micro-icons: send-now, pencil edit, delete)
  const q3Queue = layer2Mount
    ? createQ3Queue({
        mountEl: layer2Mount,
        doc: d,
        onSendNow: (item) => {
          userStoppedTurn = false
          removeQueuedMessage(item.id, storageOverride, state)
          syncFromState()
          if (typeof onSteerQueued === 'function') {
            void onSteerQueued(item)
          } else {
            void onSendMessage?.(item.body, { prioritySteer: true, quote: item.quote })
          }
        },
        onEdit: (item) => {
          removeQueuedMessage(item.id, storageOverride, state)
          c3Composer?.setValue(item.body, { focus: true })
          const legacyInput = d.getElementById?.('chat-input')
          if (legacyInput) {
            legacyInput.value = item.body
          }
          syncFromState()
        },
        onDelete: (item) => {
          removeQueuedMessage(item.id, storageOverride, state)
          syncFromState()
        },
      })
    : null

  // 5. Layer 2c: R1 Playable Inline 1–5 Experience Rating (Idle Only — NEVER Overlaps Heartbeat or Q3!)
  const r1Rating = layer2Mount
    ? createR1InlineRating({
        mountEl: layer2Mount,
        doc: d,
        win,
        submitRating,
        getProjectId: () => getChatProjectId(state),
        ...(thanksCollapseMs !== undefined ? { thanksCollapseMs } : {}),
        onComposerHintChange: (hint) => {
          activeRatingHint = hint
          c3Composer?.update({
            placeholder: hint.placeholder || undefined,
            followup: Boolean(hint.followup),
          })
        },
        onFocusComposer: () => c3Composer?.focus(),
        onClearComposer: () => {
          c3Composer?.setValue('')
          const legacyInput = d.getElementById?.('chat-input')
          if (legacyInput) legacyInput.value = ''
        },
      })
    : null

  // 6. C3 Soft Alabaster Pill Composer (Zero leading `+`, Zero-jump Stop ■ <-> Send/Queue ↑ orb)
  async function handleComposerSubmit(rawText) {
    const trimmed = String(rawText || '').trim()

    // 1) R1 Rating Intercept (1-5 -> Step 2 zero S2-D pollution; anything else -> instant vanish & send!)
    if (r1Rating) {
      const r1Outcome = await r1Rating.interceptComposerSubmit(trimmed)
      if (r1Outcome.handled) {
        return r1Outcome
      }
    }

    const pendingFiles = Array.isArray(state.composerPendingFiles) ? state.composerPendingFiles : []
    if (!trimmed && pendingFiles.length === 0) return { handled: false }

    userStoppedTurn = false

    // 2) Running engine -> Enqueue cleanly into Q3 (persisted in localStorage via state.js!)
    if (isEngineRunning() && trimmed && pendingFiles.length === 0) {
      const entry = enqueueQueuedMessage(
        {
          projectId: getChatProjectId(state),
          body: trimmed,
          quote: state.activeQuote || null,
        },
        storageOverride,
        state,
      )
      c3Composer?.setValue('')
      const legacyInput = d.getElementById?.('chat-input')
      if (legacyInput) legacyInput.value = ''
      syncFromState()
      return { queued: true, entry }
    }

    // 3) Idle -> dispatch immediately via real send handler
    c3Composer?.setValue('')
    const legacyInput = d.getElementById?.('chat-input')
    if (legacyInput) legacyInput.value = ''
    await onSendMessage?.(trimmed)
    syncFromState()
    return { sent: true }
  }

  function handleStopRequest() {
    userStoppedTurn = true
    const nowIso = new Date(nowFn()).toISOString()

    // Patch any currently running S2-D process row(s) IN-PLACE to crimson interrupted fault with `点击重试`
    if (state.s2dTurnTracesById && typeof state.s2dTurnTracesById === 'object') {
      for (const trace of Object.values(state.s2dTurnTracesById)) {
        if (!trace || !Array.isArray(trace.rows)) continue
        for (const row of trace.rows) {
          if (row && row.status === 'running') {
            row.status = 'failed'
            row.verb = '本轮生成已停止'
            row.summary = '已由用户中断，可点击重试继续'
            row.resumable = true
            row.updatedAt = nowIso
          }
        }
      }
    }
    if (state.s2dProcessRowsById && typeof state.s2dProcessRowsById === 'object') {
      for (const row of Object.values(state.s2dProcessRowsById)) {
        if (row && row.status === 'running') {
          row.status = 'failed'
          row.verb = '本轮生成已停止'
          row.summary = '已由用户中断，可点击重试继续'
          row.resumable = true
          row.updatedAt = nowIso
        }
      }
    }

    state.awaitingFrontdesk = false
    state.coordinatorReceiptState = null
    if (state.studioStatus?.state === 'running') {
      state.studioStatus = { ...state.studioStatus, state: 'idle', updatedAt: nowIso }
    }

    onStopGeneration?.()
    dispatchXuZhangEvent(win, 'xuzhang:stream-stop', {
      projectId: getChatProjectId(state),
      stoppedAt: nowIso,
    })
    syncFromState()
  }

  const c3Composer = composerMount
    ? createC3Composer({
        mountEl: composerMount,
        doc: d,
        onSubmit: handleComposerSubmit,
        onStop: handleStopRequest,
        onEscape: () => Boolean(r1Rating?.handleEscape()),
        onFilesPicked: (picked) => {
          onFilesPicked?.(picked)
          syncFromState()
        },
        onRemoveFile: (idx, file) => {
          onRemoveFile?.(idx, file)
          syncFromState()
        },
      })
    : null

  // 7. A3-L1 Multi-Primitive Single-Line Live-Action Console
  const a3Console = consoleMount
    ? createA3Console({
        mountEl: consoleMount,
        doc: d,
        win,
        nowFn,
        onOpenSwarm: (task) => {
          emitCanvasFocus({
            focusId: `foc_swarm_${task?.taskId || nowFn()}`,
            projectId: getChatProjectId(state),
            view: 'swarm',
          })
        },
      })
    : null

  async function drainNextQueuedMessage() {
    if (drainingQueue || userStoppedTurn || isEngineRunning()) return false
    const pid = getChatProjectId(state)
    const items = getQueuedMessagesForProject(pid, state.queuedMessages)
    if (items.length === 0) return false
    const next = items[0]
    drainingQueue = true
    try {
      removeQueuedMessage(next.id, storageOverride, state)
      syncFromState({ skipDrain: true })
      await onSendMessage?.(next.body, { fromQueue: true, quote: next.quote })
      return true
    } finally {
      drainingQueue = false
      syncFromState()
    }
  }

  function syncFromState({ skipDrain = false } = {}) {
    const pid = getChatProjectId(state)
    if (pid !== lastProjectId) {
      lastProjectId = pid
      userStoppedTurn = false
      wasRunning = false
    }

    const running = isEngineRunning()
    const queued = getQueuedMessagesForProject(pid, state.queuedMessages)

    // Sync S2-D pure-white stream (pre-folded `turn_trace` primary + legacy in-place process rows)
    s2dStream?.sync({
      projectId: pid,
      events: state.events,
      processRowsById: state.s2dProcessRowsById,
      processRowOrder: state.s2dProcessRowOrder,
      turnTracesById: state.s2dTurnTracesById,
      failedMessages: getFailedMessages(),
    })

    // Sync Layer 2a: Heartbeat + T1 Rotating Tips (running ONLY -> collapses to 0px when settled)
    heartbeat?.update({
      running,
      message: deriveHeartbeatMessage(state),
      startedAt: deriveHeartbeatStartTime(state),
    })

    // Sync Layer 2b: Q3 Queue
    q3Queue?.render(queued, { visible: queued.length > 0 })

    // Sync Layer 2c: R1 Rating (STRICT mutual exclusion: NEVER overlaps active Heartbeat or Q3!)
    r1Rating?.syncVisibilityContext({
      isRunning: running,
      queuedCount: queued.length,
    })

    if (layer2Mount) {
      const hasAnyLayer2 =
        running || queued.length > 0 || (r1Rating && r1Rating.getPhase() !== 'hidden')
      layer2Mount.classList.toggle('is-quiet', !hasAnyLayer2)
    }

    // Sync C3 Pill Composer
    c3Composer?.update({
      running,
      disabled: isComposerDisabled(),
      placeholder: activeRatingHint.active ? activeRatingHint.placeholder : null,
      followup: Boolean(activeRatingHint.followup),
      files: state.composerPendingFiles || [],
    })

    // Sync A3-L1 Console
    a3Console?.render(state.backgroundTasks || [], {
      swarmActive: state.activeSpace === 'repo' && state.activeLeftTab === 'swarm',
      swarmPostCount: state.swarmBoardState?.postCount || 0,
    })

    // Detect Running -> Settled Idle transition
    const justSettled = wasRunning && !running
    wasRunning = running

    if (justSettled && !userStoppedTurn) {
      if (!skipDrain && queued.length > 0) {
        void drainNextQueuedMessage()
      } else if (
        queued.length === 0 &&
        r1Rating?.getPhase() === 'hidden' &&
        (state.activeProject?.status === 'delivered' || state.activeProject?.status === 'completed')
      ) {
        const milestoneKey = `${pid || ''}:${state.activeProject.status}:${state.lastSeq || 0}`
        if (milestoneKey !== lastRatedMilestoneKey) {
          lastRatedMilestoneKey = milestoneKey
          r1Rating?.trigger({ trigger: 'milestone_idle' })
        }
      }
    }
  }

  // Listen to V5 cross-module events on window
  const handleStateSync = () => {
    // If fresh running activity arrived after a stop, allow new live state cleanly
    if (userStoppedTurn && state.studioStatus?.state === 'running') {
      userStoppedTurn = false
    }
    syncFromState()
  }
  const handleCanvasOrSpaceChange = () => {
    a3Console?.setSwarmActive(state.activeSpace === 'repo' && state.activeLeftTab === 'swarm')
  }
  win?.addEventListener?.('xuzhang:v5-state-sync', handleStateSync)
  win?.addEventListener?.('xuzhang:canvas-focus', handleCanvasOrSpaceChange)
  win?.addEventListener?.('xuzhang:preview-space-change', handleCanvasOrSpaceChange)

  // Hydrate persisted queue on mount and perform initial render
  hydrateQueuedMessages(storageOverride, state)
  syncFromState({ skipDrain: true })

  function destroy() {
    win?.removeEventListener?.('xuzhang:v5-state-sync', handleStateSync)
    win?.removeEventListener?.('xuzhang:canvas-focus', handleCanvasOrSpaceChange)
    win?.removeEventListener?.('xuzhang:preview-space-change', handleCanvasOrSpaceChange)
    sseBar?.destroy()
    s2dStream?.destroy()
    heartbeat?.destroy()
    q3Queue?.destroy()
    r1Rating?.destroy()
    c3Composer?.destroy()
    a3Console?.destroy()
  }

  const instance = {
    sseBar,
    s2dStream,
    heartbeat,
    q3Queue,
    r1Rating,
    c3Composer,
    a3Console,
    syncFromState,
    drainNextQueuedMessage,
    handleComposerSubmit,
    handleStopRequest,
    interceptComposerSubmit: (rawText) =>
      r1Rating ? r1Rating.interceptComposerSubmit(rawText) : Promise.resolve({ handled: false, dismissed: false }),
    triggerInlineRating: (detail) => r1Rating?.trigger(detail),
    isEngineRunning,
    markStoppedLatch: () => {
      userStoppedTurn = true
    },
    clearStoppedLatch: () => {
      userStoppedTurn = false
    },
    destroy,
  }

  if (win) {
    win.__v5Stream = instance
  }

  return instance
}

/**
 * Mount FE-4 V5 Stream & Dock into the live workroom context (`ctx`).
 * Idempotent: returns existing mounted instance when already attached.
 */
export function mountV5StreamDock(ctx, opts = {}) {
  if (!ctx) return null
  if (ctx.v5Stream) return ctx.v5Stream

  const d = getDocument(opts.doc)
  if (!d) return null
  const hasMount = Boolean(
    d.getElementById?.('v5-stream-root') ||
      d.getElementById?.('v5-s2d-stream-mount') ||
      d.getElementById?.('v5-c3-composer-mount'),
  )
  if (!hasMount) return null

  const dock = createV5StreamDock({
    ...opts,
    doc: d,
    getIsSending: () => Boolean(ctx.sendingMessage),
    getFailedMessages: () =>
      typeof ctx.getFailedMessagesForCurrentView === 'function'
        ? ctx.getFailedMessagesForCurrentView()
        : [],
    onSendMessage: (body, sendOpts = {}) => ctx.handleSendTextMessage?.(body, sendOpts),
    onSteerQueued: (item) =>
      ctx.steerQueuedMessage
        ? ctx.steerQueuedMessage(item)
        : ctx.handleSendTextMessage?.(item.body, { prioritySteer: true, quote: item.quote }),
    onStopGeneration: () => ctx.stopCurrentGeneration?.(),
    onRetryFailed: (localId) => void ctx.retryFailedMessage?.(localId),
    onDiscardFailed: (localId) => ctx.discardFailedMessage?.(localId),
    onRetryInterrupted: () => void ctx.retryLastInterruptedTurn?.(),
    onFilesPicked: (picked) => {
      if (!Array.isArray(state.composerPendingFiles)) state.composerPendingFiles = []
      state.composerPendingFiles.push(...picked)
      ctx.renderComposerAttachments?.()
    },
    onRemoveFile: (idx) => {
      if (Array.isArray(state.composerPendingFiles)) {
        state.composerPendingFiles.splice(idx, 1)
        ctx.renderComposerAttachments?.()
      }
    },
  })

  if (dock) {
    ctx.v5Stream = dock
  }
  return dock
}
