// Workroom `ctx` Adapter (`mountV5StreamDock`) & Core Stream Surface Builders (`v5-stream`).

import * as api from '../../modules/api.js'
import { enqueueQueuedMessage, getChatProjectId, state } from '../../modules/state.js'
import { sanitizeCustomerText } from '../../modules/team-ops.js'
import { createEl, getDocument } from './dom-svg.js'
import { createHeartbeatTips } from './heartbeat-tips.js'
import { createS2dStream } from './s2d-stream.js'
import { createSseWhisperBar } from './sse-whisper-bar.js'
import { MANUAL_RELEASE_WAIT_TEXT } from './stream-turn-state.js'

export function createStreamCoreSurfaces({
  root,
  sseMount,
  streamMount,
  layer2Mount,
  doc,
  win,
  storageOverride,
  fetchImpl,
  fetchFileLines,
  onShowToast,
  nowFn,
  onReloadForUpdate,
  recoveredCollapseMs,
  brailleTickMs,
  tipRotateMs,
  emitCanvasFocus,
  emitOpenFileDrawer,
  emitQuoteMessage,
  onRespondCard,
  onSendMessage,
  isEngineRunning,
  clearStoppedLatch,
  syncFromState,
}) {
  const sseBar = sseMount
    ? createSseWhisperBar({
        mountEl: sseMount,
        doc,
        win,
        onReconnectNow: () => state.closeSse?.reconnectNow?.(),
        onReloadForUpdate:
          typeof onReloadForUpdate === 'function' ? onReloadForUpdate : () => win?.location?.reload?.(),
        ...(recoveredCollapseMs !== undefined ? { recoveredCollapseMs } : {}),
      })
    : null

  if (sseBar && state.availableUpdateBuildHash && state.availableUpdateBuildHash !== state.runtimeBuildHash) {
    sseBar.showUpdateAvailable({
      currentBuildHash: state.runtimeBuildHash,
      latestBuildHash: state.availableUpdateBuildHash,
    })
  }

  const s2dStream = streamMount
    ? createS2dStream({
        mountEl: streamMount,
        offscreenHostEl: root || null,
        doc,
        win,
        fetchImpl,
        fetchFileLines,
        storageOverride,
        onShowToast,
        nowFn,
        sanitizeAgentText: (raw) =>
          sanitizeCustomerText(raw, { definition: state.definition, stripMdExt: true }),
        onCanvasFocus: (focusDetail) => emitCanvasFocus(focusDetail),
        onOpenFileDrawer: (drawerDetail) => emitOpenFileDrawer?.(drawerDetail),
        onQuoteMessage: (quoteDetail) => emitQuoteMessage?.(quoteDetail),
        onRespondCard: async (cardId, payload) => {
          const res = await onRespondCard?.(cardId, payload)
          syncFromState()
          return res
        },
        onSyncFromState: () => syncFromState({ skipDrain: true }),
        onQuickOptionSelect: async (promptText) => {
          const text = String(promptText || '').trim()
          if (!text) return
          clearStoppedLatch()
          if (isEngineRunning()) {
            enqueueQueuedMessage(
              { projectId: getChatProjectId(state), body: text, quote: null },
              storageOverride,
              state,
            )
            syncFromState()
            return
          }
          await onSendMessage?.(text, { quote: null })
          syncFromState()
        },
      })
    : null

  const heartbeat = layer2Mount
    ? createHeartbeatTips({
        mountEl: layer2Mount,
        doc,
        nowFn,
        ...(brailleTickMs !== undefined ? { brailleTickMs } : {}),
        ...(tipRotateMs !== undefined ? { tipRotateMs } : {}),
      })
    : null

  let manualReleaseWhisperEl = null
  if (layer2Mount) {
    manualReleaseWhisperEl = createEl(doc, 'div', 'v5-manual-release-whisper is-collapsed')
    manualReleaseWhisperEl.setAttribute('role', 'status')
    manualReleaseWhisperEl.setAttribute('aria-live', 'polite')
    const mrDot = createEl(doc, 'span', 'v5-mr-dot')
    mrDot.setAttribute('aria-hidden', 'true')
    manualReleaseWhisperEl.append(mrDot, createEl(doc, 'span', 'v5-mr-text', MANUAL_RELEASE_WAIT_TEXT))
    layer2Mount.appendChild(manualReleaseWhisperEl)
  }

  return { sseBar, s2dStream, heartbeat, manualReleaseWhisperEl }
}

export function mountV5StreamDockWithFactory(createDock, ctx, opts = {}) {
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

  const dock = createDock({
    ...opts,
    doc: d,
    onReloadForUpdate:
      typeof opts.onReloadForUpdate === 'function'
        ? opts.onReloadForUpdate
        : typeof ctx.reloadPreservingWorkspaceState === 'function'
          ? (...args) => ctx.reloadPreservingWorkspaceState(...args)
          : null,
    getIsSending: () => Boolean(ctx.sendingMessage),
    getFailedMessages: () =>
      typeof ctx.getFailedMessagesForCurrentView === 'function'
        ? ctx.getFailedMessagesForCurrentView()
        : [],
    onSendMessage: (body, sendOpts = {}) => ctx.handleSendTextMessage?.(body, sendOpts),
    onRespondCard: (cardId, payload) => ctx.handleRespondCard?.(cardId, payload),
    onShowToast:
      typeof opts.onShowToast === 'function'
        ? opts.onShowToast
        : typeof ctx.showToast === 'function'
          ? (msg, tone, ms) => ctx.showToast(msg, tone, ms)
          : null,
    onSteerQueued: (item) =>
      ctx.steerQueuedMessage
        ? ctx.steerQueuedMessage(item)
        : ctx.handleSendTextMessage?.(item.body, { prioritySteer: true, quote: item.quote }),
    onStopGeneration: () => ctx.stopCurrentGeneration?.(),
    onLowRatingSubmitted: ({ rating, projectId, ratingEventId }) => {
      if (!projectId || Number(rating) > 3) return
      void api
        .apiFetch(`/api/container/v1/projects/${encodeURIComponent(projectId)}/rating-followup`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            rating: Number(rating),
            ...(ratingEventId ? { ratingEventId: String(ratingEventId) } : {}),
          }),
        })
        .then((res) => {
          if (res?.event) {
            ctx.applyIncomingProjectEvent?.(res.event)
            ctx.renderTimeline?.()
          }
        })
        .catch(() => {})
    },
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

  if (dock) ctx.v5Stream = dock
  return dock
}
