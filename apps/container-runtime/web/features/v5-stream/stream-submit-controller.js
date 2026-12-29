// C3 Composer Submit/Stop, Collaboration Mode Switching & Region Capture Controller (`v5-stream`).

import { enqueueQueuedMessage, getChatProjectId } from '../../modules/state.js'
import {
  CHAT_FIRST_CONFIRM_CUE,
  COLLABORATION_MODE_AUTONOMOUS,
  normalizeCollaborationMode,
} from './chat-mode-control.js'
import { createRegionCaptureController } from './region-capture.js'
import { parseLeadingSlashCommand } from './slash-palette.js'
import {
  dispatchXuZhangEvent,
  isWorkerProcessRow,
  isWorkerTrace,
} from './stream-turn-state.js'

export function createStreamSubmitController({
  doc,
  win,
  state,
  storageOverride,
  nowFn,
  composerMount,
  getComposer,
  getRating,
  getSlashPalette,
  getDraftStore,
  isEngineRunning,
  isTurnStalled = () => false,
  isComposerDisabled,
  setUserStopped,
  onSend = null,
  onSendMessage,
  onStopGeneration,
  updateCollaborationMode,
  onShowToast,
  onFilesPicked,
  syncFromState,
}) {
  let savingCollaborationMode = false

  function clearComposerInput(focus = false) {
    const composer = getComposer()
    composer?.setValue('', focus ? { focus: true } : undefined)
    const legacyInput = doc.getElementById?.('chat-input')
    if (legacyInput) legacyInput.value = ''
  }

  async function handleComposerSubmit(rawText) {
    const trimmed = String(rawText || '').trim()
    const r1Rating = getRating()
    const slashPalette = getSlashPalette()
    const composer = getComposer()
    const draftStore = getDraftStore()
    const pid = getChatProjectId(state)
    const tone = composer?.getTone?.() || 'project'

    // 1) R1 Rating Intercept (1-5 -> Step 2 zero S2-D pollution; anything else -> instant vanish & send!)
    if (r1Rating) {
      const r1Outcome = await r1Rating.interceptComposerSubmit(trimmed)
      if (r1Outcome.handled) {
        draftStore?.clear(pid, tone)
        return r1Outcome
      }
    }

    // 1b) Layer 1 Slash Command Allowlist Intercept (blocks unknown `/xxx`, handles `/feedback` locally)
    const slashCheck = slashPalette
      ? slashPalette.validateBeforeSubmit(trimmed)
      : (() => {
          const parsed = parseLeadingSlashCommand(trimmed)
          if (!parsed) return { allowed: true, blocked: false, slashCommand: null, localAction: null }
          if (parsed.kind === 'blocked') {
            return { allowed: false, blocked: true, command: parsed.cmd, slashCommand: null, localAction: null }
          }
          return {
            allowed: true,
            blocked: false,
            command: parsed.cmd,
            slashCommand: parsed.id,
            localAction: parsed.localOnly ? 'feedback' : null,
          }
        })()

    if (!slashCheck.allowed) {
      return { handled: true, blocked: true, command: slashCheck.command }
    }
    if (slashCheck.localAction === 'feedback') {
      clearComposerInput(false)
      draftStore?.clear(pid, tone)
      r1Rating?.trigger({ trigger: 'slash_feedback' })
      composer?.focus()
      syncFromState()
      return { handled: true, localAction: 'feedback' }
    }

    const slashCommand = slashCheck.slashCommand || null
    const pendingFiles = Array.isArray(state.composerPendingFiles) ? state.composerPendingFiles : []
    if (!trimmed && pendingFiles.length === 0) return { handled: false }
    const openId = typeof window !== 'undefined' ? window.__v5Shell?.openIdentityDialog : null
    if (state.me && !state.me.authenticated && state.me.authMode === 'oidc' && openId) { openId('login'); return { handled: true } }

    setUserStopped(false)
    const activeQuote = state.activeQuote ? { ...state.activeQuote } : null
    const replyToSeq =
      activeQuote?.replyToSeq != null &&
      Number.isFinite(Number(activeQuote.replyToSeq)) &&
      Number(activeQuote.replyToSeq) > 0
        ? Number(activeQuote.replyToSeq)
        : null
    const replyToExcerpt = String(activeQuote?.replyToExcerpt || '').trim() || null

    // 2) Running & healthy engine -> Enqueue cleanly into Q3 (persisted in localStorage via state.js!)
    //    When the current turn is stalled/offline, keep composer unlocked for direct send!
    if (isEngineRunning() && !isTurnStalled() && trimmed && pendingFiles.length === 0) {
      const entry = enqueueQueuedMessage(
        {
          projectId: pid,
          body: trimmed,
          quote: activeQuote,
          ...(replyToSeq !== null ? { replyToSeq } : {}),
          ...(replyToExcerpt ? { replyToExcerpt } : {}),
        },
        storageOverride,
        state,
      )
      state.activeQuote = null
      clearComposerInput(false)
      draftStore?.clear(pid, tone)
      syncFromState()
      return { queued: true, entry }
    }

    // 3) Idle or stalled -> dispatch immediately via clean send callbacks (including replyToSeq/Excerpt!)
    state.activeQuote = null
    clearComposerInput(false)
    draftStore?.clear(pid, tone)
    const sendMeta = {
      quote: activeQuote,
      ...(replyToSeq !== null ? { replyToSeq } : {}),
      ...(replyToExcerpt ? { replyToExcerpt } : {}),
      ...(slashCommand ? { slashCommand } : {}),
    }
    if (typeof onSend === 'function') {
      await onSend({
        text: trimmed,
        replyToSeq,
        replyToExcerpt,
        quote: activeQuote,
        ...(slashCommand ? { slashCommand } : {}),
      })
    }
    await onSendMessage?.(trimmed, sendMeta)
    syncFromState()
    return {
      sent: true,
      ...(replyToSeq !== null ? { replyToSeq } : {}),
      ...(replyToExcerpt ? { replyToExcerpt } : {}),
      ...(slashCommand ? { slashCommand } : {}),
    }
  }

  function handleStopRequest() {
    setUserStopped(true)
    const nowIso = new Date(nowFn()).toISOString()

    // Patch any currently running Frontdesk S2-D process row(s) IN-PLACE to crimson stopped fault
    if (state.s2dTurnTracesById && typeof state.s2dTurnTracesById === 'object') {
      for (const trace of Object.values(state.s2dTurnTracesById)) {
        if (!trace || isWorkerTrace(trace) || !Array.isArray(trace.rows)) continue
        for (const row of trace.rows) {
          if (row && row.status === 'running') {
            row.status = 'failed'
            row.verb = '本轮生成已停止'
            row.summary = '已由用户停止'
            row.updatedAt = nowIso
          }
        }
      }
    }
    if (state.s2dProcessRowsById && typeof state.s2dProcessRowsById === 'object') {
      for (const row of Object.values(state.s2dProcessRowsById)) {
        if (row && !isWorkerProcessRow(row) && row.status === 'running') {
          row.status = 'failed'
          row.verb = '本轮生成已停止'
          row.summary = '已由用户停止'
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

  function getActiveCollaborationMode() {
    return normalizeCollaborationMode(state.activeProject?.collaborationMode)
  }

  function applyProjectCollaborationModeToState(projectId, mode, updatedProject = null) {
    const normalized = normalizeCollaborationMode(updatedProject?.collaborationMode ?? mode)
    if (state.activeProject && String(state.activeProject.id) === String(projectId)) {
      state.activeProject = updatedProject
        ? { ...state.activeProject, ...updatedProject, collaborationMode: normalized }
        : { ...state.activeProject, collaborationMode: normalized }
    }
    if (Array.isArray(state.projects)) {
      state.projects = state.projects.map((p) =>
        p && String(p.id) === String(projectId)
          ? { ...p, ...(updatedProject || {}), collaborationMode: normalized }
          : p,
      )
    }
    return normalized
  }

  async function handleCollaborationModeChange(nextMode, { sendConfirmCue = false } = {}) {
    const pid = getChatProjectId(state)
    const targetMode = normalizeCollaborationMode(nextMode)
    if (!pid || savingCollaborationMode) return false
    const prevMode = getActiveCollaborationMode()
    if (prevMode === targetMode && !sendConfirmCue) return true

    savingCollaborationMode = true
    applyProjectCollaborationModeToState(pid, targetMode)
    syncFromState()
    try {
      const res = await updateCollaborationMode(pid, targetMode)
      const persistedMode = applyProjectCollaborationModeToState(
        pid,
        res?.collaborationMode ?? targetMode,
        res?.project ?? null,
      )
      savingCollaborationMode = false
      dispatchXuZhangEvent(win, 'xuzhang:collaboration-mode-changed', {
        projectId: pid,
        mode: persistedMode,
      })
      syncFromState()

      if (sendConfirmCue && persistedMode === COLLABORATION_MODE_AUTONOMOUS && !isComposerDisabled()) {
        setUserStopped(false)
        if (isEngineRunning()) {
          enqueueQueuedMessage(
            { projectId: pid, body: CHAT_FIRST_CONFIRM_CUE, quote: null },
            storageOverride,
            state,
          )
        } else {
          await onSendMessage?.(CHAT_FIRST_CONFIRM_CUE, { quote: null })
        }
        syncFromState()
      }
      return true
    } catch (err) {
      savingCollaborationMode = false
      applyProjectCollaborationModeToState(pid, prevMode)
      syncFromState()
      const msg =
        (err && typeof err.message === 'string' && err.message.trim()) ||
        '切换协作模式失败，请稍后重试'
      onShowToast?.(msg, 'error', 3600)
      return false
    }
  }

  const regionCapture = composerMount
    ? createRegionCaptureController({
        doc,
        win,
        onCapturedFile: (file, meta) => {
          if (!file) return
          if (typeof file === 'object' && meta && typeof meta === 'object') {
            try {
              if (meta.previewUrl && !file.previewUrl) file.previewUrl = meta.previewUrl
              if (Number(meta.width) > 0 && !file.width) file.width = meta.width
              if (Number(meta.height) > 0 && !file.height) file.height = meta.height
            } catch {
              // ignore non-extensible File instances
            }
          }
          if (typeof onFilesPicked === 'function') {
            onFilesPicked([file], meta)
          } else {
            if (!Array.isArray(state.composerPendingFiles)) state.composerPendingFiles = []
            state.composerPendingFiles.push(file)
          }
          syncFromState()
          getComposer()?.focus()
        },
      })
    : null

  return {
    regionCapture,
    handleComposerSubmit,
    handleStopRequest,
    getActiveCollaborationMode,
    isSavingCollaborationMode: () => savingCollaborationMode,
    handleCollaborationModeChange,
  }
}
