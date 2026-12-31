// A3-L1 Live-Action Console, Canvas Focus Bridge, and rAF-Coalesced Window Event Sync (`v5-stream`).

import {
  getChatProjectId,
  getQueuedMessagesForProject,
  setActiveLeftTab,
  setActiveSpace,
} from '../../modules/state.js'
import { createA3Console } from './a3-console.js'
import { dispatchXuZhangEvent, isManualReleaseWaiting } from './stream-turn-state.js'

export function createStreamA3AndSync({
  win,
  doc,
  streamMount,
  consoleMount,
  state,
  nowFn,
  getComposer,
  isUserStopped,
  clearStoppedLatch,
  isFrontdeskActiveRaw,
  isEngineRunning,
  syncIslandHeader,
  onCanvasFocus,
  onOpenFileDrawer = null,
  onQuoteMessage = null,
  syncFromState,
}) {
  let a3Console = null
  let emittingOwnQuoteEvent = false

  function emitOpenFileDrawer(drawerPayload) {
    const projectId = drawerPayload?.projectId || getChatProjectId(state)
    const detail = {
      projectId,
      fileId: drawerPayload?.fileId || null,
      filename: drawerPayload?.filename || drawerPayload?.basename || null,
      path: drawerPayload?.path || drawerPayload?.filename || drawerPayload?.basename || null,
      section: drawerPayload?.section || null,
      mode: drawerPayload?.mode || 'diff',
      receipts: Array.isArray(drawerPayload?.receipts) ? drawerPayload.receipts : null,
      source: drawerPayload?.source || 'stream',
      issuedAt: new Date(nowFn()).toISOString(),
    }
    dispatchXuZhangEvent(win, 'ar:open-preview-drawer', detail)
    onOpenFileDrawer?.(detail)
    emitCanvasFocus({
      projectId,
      view: detail.fileId || detail.filename ? 'doc' : 'brief',
      fileId: detail.fileId,
      path: detail.path,
      basename: detail.filename,
      section: detail.section,
      source: detail.source,
      mode: detail.mode,
    })
  }

  function applyQuotedMessageToComposer(detail, { emitEvent = false } = {}) {
    if (!detail || typeof detail !== 'object') return
    const rawSeq = detail.replyToSeq ?? detail.seq ?? null
    const replyToSeq =
      rawSeq != null && Number.isFinite(Number(rawSeq)) && Number(rawSeq) > 0
        ? Number(rawSeq)
        : null
    const replyToExcerpt = String(
      detail.replyToExcerpt || detail.excerpt || detail.selectedText || '',
    )
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, 240)
    if (!replyToSeq && !replyToExcerpt) return

    const projectId = detail.projectId || getChatProjectId(state)
    const senderLabel = String(detail.senderLabel || '').trim()
    state.activeQuote = {
      replyToSeq,
      replyToExcerpt,
      selectedText: replyToExcerpt,
      ...(senderLabel ? { senderLabel } : {}),
      ...(detail.role ? { sourceRole: String(detail.role) } : {}),
    }

    if (emitEvent) {
      const eventDetail = {
        projectId,
        seq: replyToSeq,
        excerpt: replyToExcerpt,
        replyToSeq,
        replyToExcerpt,
        role: detail.role || null,
        senderLabel: senderLabel || null,
      }
      emittingOwnQuoteEvent = true
      try {
        dispatchXuZhangEvent(win, 'ar:quote-message', eventDetail)
      } finally {
        emittingOwnQuoteEvent = false
      }
      onQuoteMessage?.(eventDetail)
    }

    syncFromState()
    if (streamMount && Number.isFinite(streamMount.scrollHeight)) {
      const dist = streamMount.scrollHeight - streamMount.scrollTop - streamMount.clientHeight
      if (dist <= 180) streamMount.scrollTop = streamMount.scrollHeight
    }
    getComposer()?.focus()
  }

  function emitQuoteMessage(detail) {
    applyQuotedMessageToComposer(detail, { emitEvent: true })
  }

  function emitCanvasFocus(focusPayload) {
    const projectId = focusPayload?.projectId || getChatProjectId(state)
    const view =
      focusPayload?.view || (focusPayload?.fileId || focusPayload?.basename ? 'doc' : 'brief')
    const detail = {
      focusId: focusPayload?.focusId || `foc_ui_${nowFn()}`,
      projectId,
      view,
      fileId: focusPayload?.fileId || null,
      path: focusPayload?.path || focusPayload?.basename || null,
      basename: focusPayload?.basename || null,
      section: focusPayload?.section || null,
      page: focusPayload?.page ?? null,
      ...(focusPayload?.source ? { source: focusPayload.source } : {}),
      ...(focusPayload?.mode ? { mode: focusPayload.mode } : {}),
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

  a3Console = consoleMount
    ? createA3Console({
        mountEl: consoleMount,
        doc,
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

  let pendingSyncRafId = null
  const scheduleRaf =
    typeof win?.requestAnimationFrame === 'function' ? (cb) => win.requestAnimationFrame(cb) : null
  const cancelRaf =
    typeof win?.cancelAnimationFrame === 'function' ? (id) => win.cancelAnimationFrame(id) : null

  function cancelPendingStateSync() {
    if (pendingSyncRafId !== null) {
      cancelRaf?.(pendingSyncRafId)
      pendingSyncRafId = null
    }
  }

  function scheduleCoalescedStateSync() {
    if (!scheduleRaf) {
      syncFromState()
      return
    }
    if (pendingSyncRafId !== null) return
    pendingSyncRafId = scheduleRaf(() => {
      pendingSyncRafId = null
      syncFromState()
    })
  }

  const handleStateSync = () => {
    if (isUserStopped() && isFrontdeskActiveRaw()) clearStoppedLatch()
    scheduleCoalescedStateSync()
  }

  const handleCanvasOrSpaceChange = () => {
    a3Console?.setSwarmActive(state.activeSpace === 'repo' && state.activeLeftTab === 'swarm')
  }

  const handleQuoteToChat = (evt) => {
    const detail = evt?.detail && typeof evt.detail === 'object' ? evt.detail : null
    if (!detail || (!detail.selectedText && !detail.filename && !detail.sectionTitle && !detail.moduleId)) {
      return
    }
    state.activeQuote = {
      fileId: detail.fileId || '',
      filename: detail.filename || '当前文档',
      sectionTitle: detail.sectionTitle || '',
      selectedText: String(detail.selectedText || '').replace(/\s+/g, ' ').trim(),
      spaceScope:
        detail.spaceScope === 'shared_customer' || detail.spaceScope === 'shared_studio'
          ? detail.spaceScope
          : 'project',
      ...(detail.previewProjectId ? { previewProjectId: String(detail.previewProjectId) } : {}),
      ...(detail.previewProjectTitle ? { previewProjectTitle: String(detail.previewProjectTitle) } : {}),
      ...(detail.moduleId ? { moduleId: String(detail.moduleId) } : {}),
      ...(detail.modulePath ? { modulePath: String(detail.modulePath) } : {}),
    }
    syncFromState()
    if (streamMount && Number.isFinite(streamMount.scrollHeight)) {
      const dist = streamMount.scrollHeight - streamMount.scrollTop - streamMount.clientHeight
      if (dist <= 180) streamMount.scrollTop = streamMount.scrollHeight
    }
    getComposer()?.focus()
  }

  const handleExternalQuoteMessage = (evt) => {
    if (emittingOwnQuoteEvent) return
    applyQuotedMessageToComposer(evt?.detail, { emitEvent: false })
  }

  const handleSseStatusForHeader = () => {
    const pid = getChatProjectId(state)
    const queued = getQueuedMessagesForProject(pid, state.queuedMessages)
    syncIslandHeader({
      running: isEngineRunning(),
      queuedCount: queued.length,
      manualReleaseWaiting: isManualReleaseWaiting(state),
    })
  }

  win?.addEventListener?.('xuzhang:v5-state-sync', handleStateSync)
  win?.addEventListener?.('xuzhang:canvas-focus', handleCanvasOrSpaceChange)
  win?.addEventListener?.('xuzhang:preview-space-change', handleCanvasOrSpaceChange)
  win?.addEventListener?.('xuzhang:quote-to-chat', handleQuoteToChat)
  win?.addEventListener?.('ar:quote-message', handleExternalQuoteMessage)
  win?.addEventListener?.('xuzhang:sse-status', handleSseStatusForHeader)

  function syncA3Console() {
    if (!state.sseCatchingUp) {
      a3Console?.render(state.backgroundTasks || [], {
        swarmActive: state.activeSpace === 'repo' && state.activeLeftTab === 'swarm',
        swarmPostCount: state.swarmBoardState?.postCount || 0,
      })
    }
  }

  function destroy() {
    cancelPendingStateSync()
    win?.removeEventListener?.('xuzhang:v5-state-sync', handleStateSync)
    win?.removeEventListener?.('xuzhang:canvas-focus', handleCanvasOrSpaceChange)
    win?.removeEventListener?.('xuzhang:preview-space-change', handleCanvasOrSpaceChange)
    win?.removeEventListener?.('xuzhang:quote-to-chat', handleQuoteToChat)
    win?.removeEventListener?.('ar:quote-message', handleExternalQuoteMessage)
    win?.removeEventListener?.('xuzhang:sse-status', handleSseStatusForHeader)
    a3Console?.destroy()
  }

  return {
    a3Console,
    emitCanvasFocus,
    emitOpenFileDrawer,
    emitQuoteMessage,
    cancelPendingStateSync,
    syncA3Console,
    destroy,
  }
}
