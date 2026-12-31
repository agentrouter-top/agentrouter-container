// Project session lifecycle: opening projects, SSE live stream, fallback polling, meta sync,
// interactive card responses & payment checkout triggers.

import * as api from '../modules/api.js'
import {
  extractProjectLimitInfo,
  isActiveProjectLimitError,
} from '../kit/preview-switcher-kit.js'
import {
  clearPreviewProjectUpdated,
  computeFrontdeskWaiting,
  deriveConsultTitleFromText,
  deriveStageDisplayLabel,
  getChatProjectId,
  getPreviewProjectId,
  hydrateStudioSpecialistsIntoV5State,
  hydrateV5EventIntoState,
  hydrateV5EventsBatch,
  isNonChatEventKind,
  isPreviewDetachedFromChat,
  isProjectClosed,
  isProjectQuotaBlocked,
  isSubstantiveAgentReply,
  isUploadLocked,
  markPreviewProjectUpdated,
  pushCrossProjectNotification,
  setActiveLeftTab,
  setActiveSpace,
  state,
  syncChatAndPreviewProject,
} from '../modules/state.js'
import { renderStudioStrip } from '../modules/studio-status.js'
import { renderCoordinatorReceiptCard } from '../modules/team-ops.js'
import { stopActiveVoicePlayback } from '../modules/voice-bubble.js'
import { countVisibleProjectFiles } from '../modules/workspace-canvas.js'
import { el, rememberActiveProjectId, upsertProjectAnnotation } from './shell-ui.js'

const HIGH_FREQ_TELEMETRY_EVENT_KINDS = new Set([
  'team_activity',
  'turn_trace',
  'cli_thought',
  'cli_action',
  'tool_activity',
  'process_event',
  'coordinator_receipt',
  'subagent_tree',
  'canvas_focus',
  'canvas_activity',
  'background_tasks',
  'swarm_board_snapshot',
  'swarm_board_post',
  'agent_handoff',
  'agent_challenge',
])

const SUBSTANTIVE_META_REFRESH_KINDS = new Set([
  'file_updated',
  'deliverable',
  'card',
  'card_response',
  'milestone',
  'annotation_resolution',
])

const META_REFRESH_DEBOUNCE_MS = 450

export function shouldTriggerMetaRefreshForEvent(evt) {
  if (!evt || typeof evt !== 'object') return false
  const kind = evt.payload?.kind
  if (!kind || HIGH_FREQ_TELEMETRY_EVENT_KINDS.has(kind)) return false
  if (SUBSTANTIVE_META_REFRESH_KINDS.has(kind)) return true
  if (kind === 'text') {
    return (
      isSubstantiveAgentReply(evt) ||
      (evt.actor?.role === 'system' && evt.payload?.meta?.callbackStatus === 'sent')
    )
  }
  return false
}

export function createProjectSession(ctx) {
  let fallbackPollTimer = null
  let fallbackPollInFlight = false
  let openProjectSeq = 0
  let previewSwitchSeq = 0
  let personalSpaceSwitchSeq = 0
  let loadedProjectId = null
  let loadedProjectObj = null
  let sseCountdownTimer = null
  let sseWasDisconnected = false
  let metaRefreshDebounceTimer = null
  let metaRefreshInFlightPromise = null
  let pendingMetaRefresh = null // { syncEvents: boolean, fileUpdatedPayloads: Array<object> } | null
  let pendingStateSyncRafId = null
  let pendingStateSyncDetail = null
  let pendingSseUiRafId = null
  let pendingSseUiFlags = null // { needsLegacyTimeline: boolean, needsTeamOps: boolean, needsFrontdesk: boolean, needsFallbackCheck: boolean } | null
  let catchupHadSubstantiveEvent = false
  let catchupNeedsSyncEvents = false
  let catchupFileUpdatedPayloads = []
  const lastKnownProjectSnapshots = new Map()
  const PROJECT_DETAIL_CACHE_MAX = 12
  const projectDetailCache = new Map()

  const getCacheOwnerSubject = () => String(state.me?.subject || '')

  function getCachedProjectSnapshot(projectId) {
    if (!projectId) return null
    const snap = projectDetailCache.get(projectId)
    if (!snap) return null
    if (snap.ownerSubject !== getCacheOwnerSubject()) {
      projectDetailCache.delete(projectId)
      return null
    }
    projectDetailCache.delete(projectId)
    projectDetailCache.set(projectId, snap)
    return snap
  }

  function saveProjectSnapshot(projectId, snap) {
    if (!projectId || !snap?.project?.id) return
    const existing = projectDetailCache.get(projectId)
    const entry = {
      ownerSubject: getCacheOwnerSubject(),
      project: snap.project,
      files: Array.isArray(snap.files) ? [...snap.files] : [],
      folders: Array.isArray(snap.folders) ? [...snap.folders] : existing?.folders,
      externalRefs: Array.isArray(snap.externalRefs) ? [...snap.externalRefs] : existing?.externalRefs,
      trashCount: snap.trashCount !== undefined ? snap.trashCount : existing?.trashCount,
      artifacts: Array.isArray(snap.artifacts) ? [...snap.artifacts] : existing?.artifacts,
      artifactCounts: snap.artifactCounts !== undefined ? snap.artifactCounts : existing?.artifactCounts,
      artifactConfig: snap.artifactConfig !== undefined ? snap.artifactConfig : existing?.artifactConfig,
      annotations: Array.isArray(snap.annotations) ? [...snap.annotations] : [],
      events: Array.isArray(snap.events) ? [...snap.events] : [],
      lastEventSeq: Number.isFinite(Number(snap.lastEventSeq)) ? Number(snap.lastEventSeq) : 0,
      hasOlderEvents: Boolean(snap.hasOlderEvents),
      oldestLoadedSeq: snap.oldestLoadedSeq ?? null,
      masterDoc: snap.masterDoc !== undefined ? snap.masterDoc : existing?.masterDoc,
      readme: snap.readme !== undefined ? snap.readme : existing?.readme,
      savedAt: Date.now(),
    }
    projectDetailCache.delete(projectId)
    projectDetailCache.set(projectId, entry)
    while (projectDetailCache.size > PROJECT_DETAIL_CACHE_MAX) {
      const oldestKey = projectDetailCache.keys().next().value
      if (oldestKey === undefined) break
      projectDetailCache.delete(oldestKey)
    }
  }

  function captureCurrentProjectSnapshot(nextProjectId = null) {
    const pid = loadedProjectId
    if (!pid || pid === nextProjectId || state.projectSwitchingId) return
    const proj =
      (loadedProjectObj && loadedProjectObj.id === pid ? loadedProjectObj : null) ||
      (state.activeProject && state.activeProject.id === pid ? state.activeProject : null) ||
      (state.projects || []).find((p) => p?.id === pid) ||
      null
    if (!proj) return
    const samePreview = !state.previewProjectId || state.previewProjectId === pid
    saveProjectSnapshot(pid, {
      project: { ...proj, studioStatus: state.studioStatus ?? proj.studioStatus, usageSummary: state.usageSummary ?? proj.usageSummary },
      files: state.activeFiles,
      folders: samePreview ? state.previewFolders : undefined,
      externalRefs: samePreview ? state.previewExternalRefs : undefined,
      trashCount: samePreview ? state.previewTrashCount : undefined,
      artifacts: samePreview ? state.previewArtifacts : undefined,
      artifactCounts: samePreview ? state.previewArtifactCounts : undefined,
      artifactConfig: samePreview ? state.previewArtifactConfig : undefined,
      annotations: state.annotations,
      events: state.events,
      lastEventSeq: state.lastSeq,
      hasOlderEvents: state.hasOlderEvents,
      oldestLoadedSeq: state.oldestLoadedSeq,
      masterDoc: samePreview ? state.previewMasterDoc : undefined,
      readme: samePreview && state.activeReadme?.projectId === pid ? state.activeReadme : undefined,
    })
  }

  function resetCatchupState({ clearFlag = true } = {}) {
    catchupHadSubstantiveEvent = false
    catchupNeedsSyncEvents = false
    catchupFileUpdatedPayloads = []
    if (clearFlag) {
      state.sseCatchingUp = false
    }
  }

  function resolveRaf() {
    if (typeof requestAnimationFrame === 'function') return requestAnimationFrame
    return null
  }

  function resolveCancelRaf() {
    if (typeof cancelAnimationFrame === 'function') return cancelAnimationFrame
    return null
  }

  function isV5ShellActiveNow() {
    if (typeof document === 'undefined' || typeof document.getElementById !== 'function') return false
    const appEl = document.getElementById('app')
    return Boolean(state.layer === 'workroom' && appEl?.classList?.contains?.('v5-shell-active'))
  }

  function isV5StreamActiveNow() {
    if (!isV5ShellActiveNow()) return false
    return Boolean(ctx.v5Stream || (typeof window !== 'undefined' && window.__v5Stream))
  }

  function cancelPendingSessionCoalescers() {
    if (metaRefreshDebounceTimer) {
      clearTimeout(metaRefreshDebounceTimer)
      metaRefreshDebounceTimer = null
    }
    pendingMetaRefresh = null
    const cancelRaf = resolveCancelRaf()
    if (pendingStateSyncRafId !== null) {
      cancelRaf?.(pendingStateSyncRafId)
      pendingStateSyncRafId = null
    }
    pendingStateSyncDetail = null
    if (pendingSseUiRafId !== null) {
      cancelRaf?.(pendingSseUiRafId)
      pendingSseUiRafId = null
    }
    pendingSseUiFlags = null
    resetCatchupState({ clearFlag: true })
  }

  function insertEventOrdered(evt) {
    if (!evt || typeof evt.seq !== 'number') return false
    const list = state.events
    const len = list.length
    if (len === 0) {
      list.push(evt)
      return true
    }
    const tail = list[len - 1]
    // O(1) fast path for monotonically increasing SSE sequence numbers
    if (tail && evt.seq > tail.seq) {
      list.push(evt)
      return true
    }
    // Check tail-first for duplicate seq (most duplicates arrive near the end)
    for (let i = len - 1; i >= 0; i -= 1) {
      const s = list[i]?.seq
      if (s === evt.seq) return false
      if (typeof s === 'number' && s < evt.seq) {
        list.splice(i + 1, 0, evt)
        return true
      }
    }
    list.unshift(evt)
    return true
  }

  function scheduleV5StateSync(detail) {
    const raf = resolveRaf()
    if (!raf) {
      dispatchXuZhangEvent('xuzhang:v5-state-sync', detail)
      return
    }
    if (!pendingStateSyncDetail) {
      pendingStateSyncDetail = detail
    } else if (
      pendingStateSyncDetail.kind === 'swarm_board' ||
      pendingStateSyncDetail.kind === 'file_updated'
    ) {
      pendingStateSyncDetail = { ...detail, kind: pendingStateSyncDetail.kind }
    } else {
      pendingStateSyncDetail = detail
    }
    if (pendingStateSyncRafId !== null) return
    pendingStateSyncRafId = raf(() => {
      pendingStateSyncRafId = null
      const payload = pendingStateSyncDetail
      pendingStateSyncDetail = null
      if (payload) {
        dispatchXuZhangEvent('xuzhang:v5-state-sync', payload)
      }
    })
  }

  function flushSseUiNow(flags) {
    if (!flags) return
    if (flags.needsLegacyTimeline && !isV5StreamActiveNow()) {
      ctx.renderTimeline?.()
    } else if (flags.needsTeamOps && !isV5ShellActiveNow()) {
      ctx.renderTeamOpsSurfaces?.()
    }
    if (flags.needsFrontdesk) {
      ctx.refreshFrontdeskIndicator?.()
    }
    if (flags.needsFallbackCheck) {
      ensureFallbackPolling()
    }
  }

  function scheduleSseUiRender({
    needsLegacyTimeline = false,
    needsTeamOps = false,
    needsFrontdesk = false,
    needsFallbackCheck = false,
  } = {}) {
    const raf = resolveRaf()
    if (!raf) {
      flushSseUiNow({ needsLegacyTimeline, needsTeamOps, needsFrontdesk, needsFallbackCheck })
      return
    }
    if (!pendingSseUiFlags) {
      pendingSseUiFlags = {
        needsLegacyTimeline: Boolean(needsLegacyTimeline),
        needsTeamOps: Boolean(needsTeamOps),
        needsFrontdesk: Boolean(needsFrontdesk),
        needsFallbackCheck: Boolean(needsFallbackCheck),
      }
    } else {
      pendingSseUiFlags.needsLegacyTimeline ||= Boolean(needsLegacyTimeline)
      pendingSseUiFlags.needsTeamOps ||= Boolean(needsTeamOps)
      pendingSseUiFlags.needsFrontdesk ||= Boolean(needsFrontdesk)
      pendingSseUiFlags.needsFallbackCheck ||= Boolean(needsFallbackCheck)
    }
    if (pendingSseUiRafId !== null) return
    pendingSseUiRafId = raf(() => {
      pendingSseUiRafId = null
      const flags = pendingSseUiFlags
      pendingSseUiFlags = null
      flushSseUiNow(flags)
    })
  }

  function scheduleMetaRefresh({
    syncEvents = false,
    fileUpdatedPayload = null,
    fileUpdatedPayloads = null,
  } = {}) {
    if (!getChatProjectId()) return
    if (!pendingMetaRefresh) {
      pendingMetaRefresh = { syncEvents: Boolean(syncEvents), fileUpdatedPayloads: [] }
    } else if (syncEvents) {
      pendingMetaRefresh.syncEvents = true
    }
    if (fileUpdatedPayload) {
      pendingMetaRefresh.fileUpdatedPayloads.push(fileUpdatedPayload)
    }
    if (Array.isArray(fileUpdatedPayloads) && fileUpdatedPayloads.length > 0) {
      pendingMetaRefresh.fileUpdatedPayloads.push(...fileUpdatedPayloads)
    }
    if (metaRefreshDebounceTimer) {
      clearTimeout(metaRefreshDebounceTimer)
    }
    metaRefreshDebounceTimer = setTimeout(() => {
      metaRefreshDebounceTimer = null
      const req = pendingMetaRefresh
      pendingMetaRefresh = null
      if (!req) return
      void refreshActiveProjectMeta({
        syncEvents: req.syncEvents,
        fileUpdatedPayloads: req.fileUpdatedPayloads,
      })
    }, META_REFRESH_DEBOUNCE_MS)
  }

  function dispatchXuZhangEvent(eventName, detail) {
    if (typeof window === 'undefined' || typeof window.dispatchEvent !== 'function') return false
    try {
      const evt =
        typeof CustomEvent === 'function'
          ? new CustomEvent(eventName, { detail })
          : { type: eventName, detail }
      return window.dispatchEvent(evt)
    } catch {
      return false
    }
  }

  function clearSseCountdownTimer() {
    if (sseCountdownTimer) {
      clearInterval(sseCountdownTimer)
      sseCountdownTimer = null
    }
  }

  function isBrowserOffline() {
    return typeof navigator !== 'undefined' && navigator.onLine === false
  }

  async function safeFetchMasterDoc(projectId) {
    if (!projectId) return { available: false }
    try {
      const doc = await api.getProjectMasterDoc(projectId)
      return doc && doc.available === true ? doc : { available: false }
    } catch {
      return { available: false }
    }
  }

  async function safeFetchProjectReadme(projectId) {
    if (!projectId) return null
    try {
      const readme = await api.getProjectReadme(projectId)
      return readme && typeof readme.markdown === 'string' ? readme : null
    } catch {
      return null
    }
  }

  async function refreshPersonalSpaceFiles(opts = {}) {
    state.__personalSpaceHydrating = true
    try {
      const res = await api.listPersonalSpaceFiles(opts)
      const files = Array.isArray(res?.files) ? res.files : []
      const groups = Array.isArray(res?.groups) ? res.groups : []
      const looseFiles = Array.isArray(res?.looseFiles) ? res.looseFiles : []
      state.personalSpaceFiles = files
      state.personalSpaceGroups = groups
      state.personalSpaceLooseFiles = looseFiles
      state.personalSpaceTotalBytes = Math.max(0, Number(res?.totalBytes || 0) || 0)
      state.__personalSpaceHydratedAt = Date.now()
      return res
    } catch {
      return null
    } finally {
      state.__personalSpaceHydrating = false
    }
  }

  function emitCrossProjectNotification(notif = {}) {
    if (!notif?.projectId) return null
    markPreviewProjectUpdated(notif.projectId)
    const record = pushCrossProjectNotification(notif)
    if (!record) return null
    dispatchXuZhangEvent('xuzhang:cross-project-notify', record)
    return record
  }

  function reconcileCrossProjectCompletions(projectsList = state.projects) {
    const list = Array.isArray(projectsList) ? projectsList : []
    const visiblePreviewId = state.activeSpace === 'repo' ? getPreviewProjectId() : null
    for (const proj of list) {
      if (!proj?.id) continue
      const prev = lastKnownProjectSnapshots.get(proj.id)
      const currStudioState = String(proj.studioStatus?.state || 'idle')
      const currStatus = String(proj.status || 'open')
      const currUpdatedAt = String(proj.updatedAt || '')
      const currSeq = Number(proj.lastEventSeq || 0) || 0

      if (prev && proj.id !== visiblePreviewId) {
        const wasWorking =
          prev.studioState === 'running' ||
          prev.status === 'in_progress' ||
          prev.status === 'claimed'
        const becameDelivered =
          (currStatus === 'delivered' || currStatus === 'completed') &&
          prev.status !== currStatus
        const finishedRunning = prev.studioState === 'running' && currStudioState === 'idle'

        if (becameDelivered || (wasWorking && finishedRunning)) {
          const summary =
            currStatus === 'delivered'
              ? `《${proj.title || '工程'}》成稿已生成`
              : currStatus === 'completed'
                ? `《${proj.title || '工程'}》已完成交付`
                : `《${proj.title || '工程'}》后台任务已完成`
          emitCrossProjectNotification({
            id: `cpn_${proj.id}_${currStatus}_${currSeq || currUpdatedAt || Date.now()}`,
            projectId: proj.id,
            projectTitle: proj.title || '后台工程',
            summary,
            targetView: proj.primaryDocFileId ? 'doc' : 'brief',
            targetFileId: proj.primaryDocFileId || null,
            kind: becameDelivered ? 'delivered' : 'completed',
          })
        }
      }

      lastKnownProjectSnapshots.set(proj.id, {
        status: currStatus,
        studioState: currStudioState,
        updatedAt: currUpdatedAt,
        lastEventSeq: currSeq,
      })
    }
  }

  function handleCanvasFocusEvent(rawFocus) {
    if (!rawFocus || typeof rawFocus !== 'object') return null
    const view = ['brief', 'doc', 'swarm', 'personal'].includes(String(rawFocus.view || ''))
      ? String(rawFocus.view)
      : rawFocus.fileId || rawFocus.path
        ? 'doc'
        : 'brief'
    const normalized = {
      focusId: String(rawFocus.focusId || `foc_${Date.now()}`),
      projectId: rawFocus.projectId ? String(rawFocus.projectId) : getChatProjectId(),
      view,
      fileId: rawFocus.fileId ? String(rawFocus.fileId) : null,
      area: rawFocus.area ? String(rawFocus.area) : null,
      path: rawFocus.path ? String(rawFocus.path) : null,
      basename: rawFocus.basename ? String(rawFocus.basename) : null,
      section: rawFocus.section ? String(rawFocus.section) : null,
      page: Number.isFinite(Number(rawFocus.page)) ? Number(rawFocus.page) : null,
      highlight: rawFocus.highlight ? String(rawFocus.highlight) : null,
      issuedAt:
        typeof rawFocus.issuedAt === 'string' && rawFocus.issuedAt
          ? rawFocus.issuedAt
          : new Date().toISOString(),
    }

    // Update ONLY Left Preview Canvas state — NEVER touch right conversation SSE, queue, or draft!
    state.lastCanvasFocus = normalized
    if (normalized.view === 'personal') {
      setActiveSpace('personal')
    } else {
      setActiveSpace('repo')
      setActiveLeftTab(normalized.view)
    }
    if (normalized.fileId || normalized.path || normalized.basename) {
      state.activePreviewFile = {
        ...(state.activePreviewFile || {}),
        id: normalized.fileId,
        path: normalized.path,
        filename: normalized.basename || (normalized.path ? normalized.path.split('/').pop() : null),
        area: normalized.area,
        section: normalized.section,
        page: normalized.page,
        highlight: normalized.highlight,
        space: normalized.view === 'personal' ? 'personal' : 'repo',
      }
    }

    dispatchXuZhangEvent('xuzhang:canvas-focus', normalized)
    return normalized
  }

  function handleNetworkStatusChange(isOnline) {
    if (!state.activeProjectId || state.viewMode !== 'workroom') return
    if (!isOnline) {
      clearSseCountdownTimer()
      sseWasDisconnected = true
      state.sseConnectionState = 'offline'
      dispatchXuZhangEvent('xuzhang:sse-status', {
        state: 'offline',
        status: 'offline',
        recovered: false,
        attempt: state.sseReconnectAttempt,
        delayMs: null,
        remainingSeconds: null,
        nextRetryAt: null,
        projectId: state.activeProjectId,
        reconnectNow: () => state.closeSse?.reconnectNow?.(),
      })
      return
    }
    if (state.closeSse?.isClosed?.()) {
      connectWorkroomSse(state.activeProjectId)
    } else {
      state.closeSse?.reconnectNow?.()
    }
  }

  function handleActiveProjectLimitError(err) {
    if (!isActiveProjectLimitError(err)) return false
    const info = extractProjectLimitInfo(err, state.projectQuota)
    state.projectQuota = {
      ...(state.projectQuota || {}),
      activeCount: info.activeCount,
      archivedCount: info.archivedCount,
      maxActiveProjects: info.maxActiveProjects,
      exempt: false,
    }
    state.previewLimitError = info
    if (state.viewMode === 'workroom') {
      if (!ctx.workspaceCanvas?.isOpen?.() && typeof window !== 'undefined' && window.innerWidth >= 1024) {
        const defaultTarget = ctx.workspaceCanvas?.getDefaultOpenFile?.()
        if (defaultTarget) {
          void ctx.workspaceCanvas.openFile(defaultTarget)
        } else {
          ctx.workspaceCanvas?.openEmptyProjectPreview?.(state.previewProject || state.activeProject)
        }
      }
      ctx.renderCanvasProjectTabs?.()
    }
    const summaryText =
      info.maxActiveProjects > 0
        ? `活跃工程已达上限（${info.activeCount}/${info.maxActiveProjects}），请归档已完成工程释放名额或升级套餐`
        : info.message || '活跃工程已达上限，请归档已完成工程释放名额或升级套餐'
    ctx.showToast(summaryText, 'warn', 5200)
    return true
  }

  async function switchPreviewProject(projectId, opts = {}) {
    if (!projectId) return false
    const seq = ++previewSwitchSeq
    if (ctx.workspaceCanvas?.hasUnsavedChanges?.()) {
      await ctx.workspaceCanvas.flushUnsavedDraft()
    }

    const [detail, masterDoc, readme] = await Promise.all([
      api.getProjectDetail(projectId),
      safeFetchMasterDoc(projectId),
      opts.loadReadme === false ? Promise.resolve(null) : safeFetchProjectReadme(projectId),
    ])
    if (seq !== previewSwitchSeq) return false

    const nextProj = detail.project
    const nextFiles = Array.isArray(detail.files) ? detail.files : []
    const nextAnns = Array.isArray(detail.annotations) ? detail.annotations : []

    // CRITICAL DECOUPLING INVARIANT:
    // Update ONLY Left Preview Space/Repo state — NEVER touch chatProjectId, chatProject,
    // events, lastSeq, SSE stream, queuedMessages, s2dProcessRowsById, or composer draft!
    const prevPreviewId = state.previewProjectId
    setActiveSpace('repo')
    state.previewProjectId = nextProj.id
    state.previewProject = nextProj
    state.previewFiles = nextFiles
    if (prevPreviewId !== nextProj.id) {
      state.activePreviewFile = null
      state.activeCanvasFileId = null
      state.previewArtifacts = Array.isArray(detail.artifacts) ? detail.artifacts : []
      state.previewArtifactCounts = detail.artifactCounts || null
      state.previewArtifactConfig = detail.artifactConfig || null
      state.artifactFreshDot = false
      state.a3PopoverOpen = false
      if (state.treeSelectedIds instanceof Set) state.treeSelectedIds.clear()
      state.treeSelectionAnchorId = null
      state.treeEditingNodeKey = null
    } else if (Array.isArray(detail.artifacts)) {
      state.previewArtifacts = detail.artifacts
      if (detail.artifactCounts) state.previewArtifactCounts = detail.artifactCounts
      if (detail.artifactConfig) state.previewArtifactConfig = detail.artifactConfig
    }
    if (Array.isArray(detail.folders)) state.previewFolders = detail.folders
    else if (prevPreviewId !== nextProj.id) state.previewFolders = []
    if (Array.isArray(detail.externalRefs)) state.previewExternalRefs = detail.externalRefs
    else if (prevPreviewId !== nextProj.id) state.previewExternalRefs = []
    if (detail.trashCount !== undefined) {
      state.previewTrashCount = Math.max(0, Number(detail.trashCount) || 0)
    } else if (prevPreviewId !== nextProj.id) {
      state.previewTrashCount = 0
    }
    state.previewAnnotations = nextAnns
    state.previewMasterDoc = masterDoc?.available ? masterDoc : null
    state.activeReadme = readme
    if (opts.tab) {
      setActiveLeftTab(opts.tab)
    }
    clearPreviewProjectUpdated(nextProj.id)

    // Keep activeFiles / annotations synced ONLY when preview matches the chat project
    if (nextProj.id === getChatProjectId()) {
      state.activeFiles = nextFiles
      state.annotations = nextAnns
    }

    await ctx.workspaceCanvas?.switchPreviewProject?.(nextProj, {
      files: nextFiles,
      events: Array.isArray(detail.events) ? detail.events : [],
      annotations: nextAnns,
      masterDoc: masterDoc?.available ? masterDoc : { available: false },
      chatProjectId: getChatProjectId(),
    })

    ctx.renderCanvasProjectTabs?.()
    ctx.updateOpenCanvasButton()
    ctx.updateSpaceTriggerBadges()
    ctx.renderCurrentStudioDrawer()
    dispatchXuZhangEvent('xuzhang:preview-space-change', {
      space: 'repo',
      projectId: nextProj.id,
      project: nextProj,
      files: nextFiles,
      readme: state.activeReadme,
    })
    return true
  }

  async function switchPreviewSpace(space, opts = {}) {
    if (space !== 'repo' && space !== 'personal') return false
    if (space === 'personal') {
      const seq = ++personalSpaceSwitchSeq
      if (ctx.workspaceCanvas?.hasUnsavedChanges?.()) {
        await ctx.workspaceCanvas.flushUnsavedDraft()
      }
      // CRITICAL DECOUPLING INVARIANT:
      // Switching Left Preview to Personal Space NEVER drops/resets Right 40% SSE,
      // chatProjectId, events, queuedMessages, or composer draft!
      setActiveSpace('personal')
      if (opts.skipFetch !== true) {
        await refreshPersonalSpaceFiles({ signal: opts.signal })
        if (seq !== personalSpaceSwitchSeq) return false
      }
      dispatchXuZhangEvent('xuzhang:preview-space-change', {
        space: 'personal',
        projectId: getPreviewProjectId(),
        files: state.personalSpaceFiles,
        groups: state.personalSpaceGroups,
        looseFiles: state.personalSpaceLooseFiles,
      })
      return true
    }

    // Switching back to Engineering Repo space
    const targetProjectId = opts.projectId || getPreviewProjectId() || getChatProjectId()
    if (targetProjectId && (opts.projectId && opts.projectId !== getPreviewProjectId() || opts.forceReload)) {
      return switchPreviewProject(targetProjectId, opts)
    }
    setActiveSpace('repo')
    if (opts.tab) {
      setActiveLeftTab(opts.tab)
    }
    dispatchXuZhangEvent('xuzhang:preview-space-change', {
      space: 'repo',
      projectId: targetProjectId,
      project: state.previewProject || state.activeProject,
      files: state.previewFiles,
      readme: state.activeReadme,
    })
    return true
  }

  async function handleArchiveProject(projectId, projObj = null) {
    if (!projectId) return false
    try {
      await api.archiveProject(projectId)
      state.previewLimitError = null
      await ctx.refreshProjectsOnly()
      const archivedTitle =
        projObj?.title ||
        state.projects.find((p) => p?.id === projectId)?.title ||
        '该工程'
      ctx.showToast(`已归档「${archivedTitle}」，已释放 1 个活跃工程名额`, 'ok', 3600)

      if (getPreviewProjectId() === projectId) {
        const nextActive = (state.projects || []).find(
          (p) => p && !p.purgedAt && !p.archivedAt && p.id !== projectId,
        )
        if (nextActive) {
          await switchPreviewProject(nextActive.id)
        } else {
          const updatedProj = (state.projects || []).find((p) => p?.id === projectId) || projObj
          if (updatedProj) {
            state.previewProject = updatedProj
          }
          ctx.renderCanvasProjectTabs?.()
        }
      } else {
        ctx.renderCanvasProjectTabs?.()
      }
      return true
    } catch (err) {
      ctx.showToast(err?.message || '归档工程失败，请重试', 'warn')
      return false
    }
  }

  async function handleUnarchiveProject(projectId, projObj = null) {
    if (!projectId) return false
    try {
      await api.unarchiveProject(projectId)
      state.previewLimitError = null
      await ctx.refreshProjectsOnly()
      const restoredTitle =
        projObj?.title ||
        state.projects.find((p) => p?.id === projectId)?.title ||
        '该工程'
      ctx.showToast(`已恢复「${restoredTitle}」为活跃工程`, 'ok', 3400)
      await switchPreviewProject(projectId)
      return true
    } catch (err) {
      if (handleActiveProjectLimitError(err)) return false
      ctx.showToast(err?.message || '恢复工程失败，请重试', 'warn')
      return false
    }
  }

  async function startNewPreviewProjectFromStrip() {
    try {
      await ctx.ensureGuestAuthenticated()
      const created = await api.createProject({
        title: '未命名工程',
        workflowMode: 'direct',
        intakeData: { entry: 'blank_project' },
      })
      state.previewLimitError = null
      await ctx.refreshProjectsOnly()
      await switchPreviewProject(created.project.id)
      ctx.showToast('已创建新工程并切换右侧预览（左侧主对话保持不变）', 'ok', 3400)
      return created.project
    } catch (err) {
      if (handleActiveProjectLimitError(err)) return null
      ctx.showToast(err?.message || '新建工程失败，请重试', 'warn')
      return null
    }
  }

  async function createOrGetConsultProject(seedText, entry = 'atelier_consult') {
    await ctx.ensureGuestAuthenticated()
    const existingId = getChatProjectId()
    if (existingId && state.activeProject) {
      return { project: state.activeProject, isNewlyCreated: false }
    }

    const title = deriveConsultTitleFromText(seedText)
    const intakeData = { entry }
    const created = await api.createProject({
      title,
      workflowMode: 'direct',
      intakeData,
    })
    return { project: created.project, isNewlyCreated: true }
  }

  function stopFallbackPolling({ cancelCoalescers = false } = {}) {
    if (fallbackPollTimer) {
      clearInterval(fallbackPollTimer)
      fallbackPollTimer = null
    }
    clearSseCountdownTimer()
    if (cancelCoalescers) {
      cancelPendingSessionCoalescers()
    }
    fallbackPollInFlight = false
  }

  function syncL1InlineStatusInPlace(teamState) {
    const tl = el('timeline')
    if (!tl) return
    const existing = el('coordinator-receipt-card')
    if (!teamState?.coordinatorReceipt) {
      if (existing) existing.remove()
      return
    }
    const nextEl = renderCoordinatorReceiptCard({
      receipt: teamState.coordinatorReceipt,
      onJumpToFile: (fileId) => ctx.openFileInWorkspaceCanvas(fileId),
    })
    if (!nextEl) {
      if (existing) existing.remove()
      return
    }
    if (existing) {
      existing.replaceWith(nextEl)
    } else {
      tl.appendChild(nextEl)
    }
  }

  function shouldPollFallback() {
    if (!state.activeProjectId || state.viewMode !== 'workroom') return false
    if (state.sseCatchingUp) return false
    if (isProjectClosed(state.activeProject)) return false
    return Boolean(
      state.awaitingFrontdesk ||
        state.studioStatus?.state === 'running' ||
        state.sseStatus === 'reconnecting',
    )
  }

  async function runFallbackEventsPoll() {
    if (
      fallbackPollInFlight ||
      state.sseCatchingUp ||
      !state.activeProjectId ||
      state.viewMode !== 'workroom'
    ) {
      return
    }
    fallbackPollInFlight = true
    try {
      const res = await api.getProjectEvents(state.activeProjectId, state.lastSeq)
      const incoming = Array.isArray(res?.events) ? res.events : []
      if (incoming.length > 0) {
        let anyAdded = false
        let anyChatChange = false
        let anyMetaRefreshNeeded = false
        let anyAnnotationResolution = false
        for (const evt of incoming) {
          const resApply = applyIncomingProjectEvent(evt)
          if (resApply.added) {
            anyAdded = true
            if (!resApply.isNonChat) anyChatChange = true
            if (resApply.needsMetaRefresh && !resApply.isFileUpdated) {
              anyMetaRefreshNeeded = true
              if (evt.payload?.kind === 'annotation_resolution') {
                anyAnnotationResolution = true
              }
            }
          }
        }
        if (anyAdded) {
          const v5StreamActive = isV5StreamActiveNow()
          const v5Active = isV5ShellActiveNow()
          scheduleSseUiRender({
            needsLegacyTimeline: !v5StreamActive && (anyChatChange || !v5Active),
            needsTeamOps: !v5Active,
            needsFrontdesk: true,
            needsFallbackCheck: false,
          })
          if (anyMetaRefreshNeeded) {
            if (state.sseCatchingUp) {
              catchupHadSubstantiveEvent = true
              if (anyAnnotationResolution) catchupNeedsSyncEvents = true
            } else {
              scheduleMetaRefresh({ syncEvents: anyAnnotationResolution })
            }
          }
        }
      }
      ensureFallbackPolling()
    } catch {
      // Non-fatal; next interval or SSE will recover
    } finally {
      fallbackPollInFlight = false
    }
  }

  function ensureFallbackPolling() {
    if (!shouldPollFallback()) {
      stopFallbackPolling()
      return
    }
    if (!fallbackPollTimer) {
      fallbackPollTimer = setInterval(() => {
        void runFallbackEventsPoll()
      }, 2500)
    }
  }

  function applyIncomingProjectEvent(evt) {
    if (!evt || typeof evt.seq !== 'number') return { added: false }
    if (!insertEventOrdered(evt)) {
      return { added: false }
    }
    state.lastSeq = Math.max(state.lastSeq, evt.seq)
    state.closeSse?.updateCursor?.(state.lastSeq)
    if (loadedProjectId && loadedProjectId === state.activeProjectId) {
      const cached = projectDetailCache.get(loadedProjectId)
      if (cached && cached.ownerSubject === getCacheOwnerSubject()) {
        cached.events = [...state.events]
        cached.lastEventSeq = state.lastSeq
        cached.savedAt = Date.now()
      }
    }

    const kind = evt.payload?.kind
    const hydrated = hydrateV5EventIntoState(evt)
    const fileUpdateExtra =
      kind === 'file_updated'
        ? {
            fileId: evt.payload?.fileId || null,
            previousFileId: evt.payload?.previousFileId || null,
            operation: evt.payload?.operation || null,
            versionNum: evt.payload?.versionNum || null,
            version: evt.payload?.version || null,
            filename: evt.payload?.filename || null,
          }
        : {}
    if (hydrated.changed) {
      scheduleV5StateSync({
        kind: hydrated.kind,
        eventId: hydrated.eventId || null,
        projectId: state.activeProjectId,
        ...fileUpdateExtra,
      })
    } else {
      scheduleV5StateSync({
        kind: kind || 'event',
        projectId: state.activeProjectId,
        ...fileUpdateExtra,
      })
    }

    const catchingUp = Boolean(state.sseCatchingUp)

    if (
      isSubstantiveAgentReply(evt) ||
      (evt.actor?.role === 'system' && evt.payload?.meta?.callbackStatus === 'sent')
    ) {
      state.awaitingFrontdesk = false
      state.coordinatorReceiptState = null
      if (!catchingUp && (state.activeSpace === 'personal' || isPreviewDetachedFromChat())) {
        emitCrossProjectNotification({
          id: `cpn_reply_${state.activeProjectId}_${evt.seq}`,
          projectId: state.activeProjectId,
          projectTitle: state.activeProject?.title || '主对话工程',
          summary: `《${state.activeProject?.title || '主对话工程'}》收到新回复`,
          targetView: 'brief',
          kind: 'reply',
        })
      }
    } else if (kind === 'coordinator_receipt') {
      state.coordinatorReceiptState = {
        ...evt.payload,
        active: true,
        startedAt: state.coordinatorReceiptState?.startedAt || evt.createdAt,
      }
    } else if (kind === 'file_updated' && evt.payload?.fileId) {
      ctx.workspaceCanvas?.invalidateBufferCache?.([evt.payload.fileId, evt.payload.previousFileId])
      if (catchingUp) {
        catchupHadSubstantiveEvent = true
        catchupNeedsSyncEvents = true
        catchupFileUpdatedPayloads.push(evt.payload)
      } else {
        scheduleMetaRefresh({ syncEvents: true, fileUpdatedPayload: evt.payload })
        if (state.activeSpace === 'personal' || isPreviewDetachedFromChat()) {
          emitCrossProjectNotification({
            id: `cpn_file_${state.activeProjectId}_${evt.seq}`,
            projectId: state.activeProjectId,
            projectTitle: state.activeProject?.title || '主对话工程',
            summary: `《${evt.payload.filename || state.activeProject?.title || '文档'}》已更新`,
            targetView: 'doc',
            targetFileId: evt.payload.fileId,
            kind: 'file_updated',
          })
        }
      }
    }

    return {
      added: true,
      isFileUpdated: kind === 'file_updated',
      isNonChat: isNonChatEventKind(kind),
      needsMetaRefresh: shouldTriggerMetaRefreshForEvent(evt),
    }
  }

  function connectWorkroomSse(projectId) {
    clearSseCountdownTimer()
    sseWasDisconnected = false
    state.closeSse?.()
    state.sseStatus = 'connecting'
    state.sseConnectionState = isBrowserOffline() ? 'offline' : 'connected'
    state.sseReconnectAttempt = 0
    state.sseReconnectNextRetryAt = null
    resetCatchupState({ clearFlag: false })
    const knownHeadSeq = Number(state.activeProject?.lastEventSeq || 0)
    state.sseCatchingUp = Number.isFinite(knownHeadSeq) && knownHeadSeq > state.lastSeq
    state.closeSse = api.connectProjectSse(projectId, state.lastSeq, {
      onStatusChange: (nextStatus, meta = {}) => {
        state.sseStatus = nextStatus
        if (nextStatus === 'reconnecting') {
          clearSseCountdownTimer()
          sseWasDisconnected = true
          const nextConnState = isBrowserOffline() ? 'offline' : 'reconnecting'
          state.sseConnectionState = nextConnState
          state.sseReconnectAttempt = Number(meta.attempt || state.sseReconnectAttempt || 1)
          const delayMs = Number.isFinite(Number(meta.delayMs)) ? Number(meta.delayMs) : null
          const nextRetryAt =
            Number.isFinite(Number(meta.nextRetryAt))
              ? Number(meta.nextRetryAt)
              : delayMs !== null
                ? Date.now() + delayMs
                : state.sseReconnectNextRetryAt
          state.sseReconnectNextRetryAt = nextRetryAt

          const computeRemaining = () =>
            nextRetryAt ? Math.max(0, Math.ceil((nextRetryAt - Date.now()) / 1000)) : null

          const emitReconnecting = () => {
            dispatchXuZhangEvent('xuzhang:sse-status', {
              state: state.sseConnectionState,
              status: nextConnState,
              recovered: false,
              attempt: state.sseReconnectAttempt,
              delayMs,
              remainingSeconds: computeRemaining(),
              nextRetryAt,
              projectId,
              reconnectNow: () => state.closeSse?.reconnectNow?.(),
            })
          }
          emitReconnecting()
          if (nextRetryAt && delayMs && delayMs >= 1000) {
            sseCountdownTimer = setInterval(() => {
              if (state.sseStatus !== 'reconnecting') {
                clearSseCountdownTimer()
                return
              }
              emitReconnecting()
            }, 1000)
          }
        } else if (nextStatus === 'connected') {
          clearSseCountdownTimer()
          const recovered = Boolean(meta.recovered || sseWasDisconnected)
          sseWasDisconnected = false
          state.sseConnectionState = 'connected'
          state.sseReconnectAttempt = 0
          state.sseReconnectNextRetryAt = null
          if (recovered) {
            state.sseRecoveredAt = Date.now()
            resetCatchupState({ clearFlag: false })
            state.sseCatchingUp = true
          }
          dispatchXuZhangEvent('xuzhang:sse-status', {
            state: 'connected',
            status: recovered ? 'recovered' : 'connected',
            recovered,
            attempt: 0,
            delayMs: null,
            remainingSeconds: 0,
            nextRetryAt: null,
            projectId,
          })
        } else if (nextStatus === 'closed') {
          clearSseCountdownTimer()
          resetCatchupState({ clearFlag: true })
        }
        if (!isV5StreamActiveNow()) {
          ctx.renderTeamOpsSurfaces?.()
        }
        ensureFallbackPolling()
      },
      onError: () => {
        ensureFallbackPolling()
      },
      onServerRestarting: () => {
        resetCatchupState({ clearFlag: false })
        state.sseCatchingUp = true
      },
      onServerHello: (data) => {
        const nextHash = typeof data?.buildHash === 'string' ? data.buildHash.trim() : ''
        if (!nextHash) return
        if (!state.runtimeBuildHash) {
          state.runtimeBuildHash = nextHash
          return
        }
        if (state.runtimeBuildHash !== nextHash) {
          state.availableUpdateBuildHash = nextHash
          dispatchXuZhangEvent('xuzhang:app-update-available', {
            currentBuildHash: state.runtimeBuildHash,
            latestBuildHash: nextHash,
            projectId,
          })
        }
      },
      onCanvasFocus: (focusPayload) => {
        handleCanvasFocusEvent(focusPayload)
      },
      onArtifactUpserted: (data) => {
        if (!data || typeof data !== 'object') return
        if (data.projectId && data.projectId === getPreviewProjectId()) {
          if (data.artifact?.id) {
            const list = Array.isArray(state.previewArtifacts) ? [...state.previewArtifacts] : []
            const idx = list.findIndex((a) => a && a.id === data.artifact.id)
            if (idx >= 0) list[idx] = { ...list[idx], ...data.artifact }
            else list.unshift(data.artifact)
            list.sort((a, b) => {
              const orderDiff = (Number(a?.displayOrder ?? 0) || 0) - (Number(b?.displayOrder ?? 0) || 0)
              if (orderDiff !== 0) return orderDiff
              const updDiff = String(b?.updatedAt || b?.createdAt || '').localeCompare(String(a?.updatedAt || a?.createdAt || ''))
              if (updDiff !== 0) return updDiff
              return String(a?.createdAt || '').localeCompare(String(b?.createdAt || ''))
            })
            state.previewArtifacts = list
          }
          if (data.counts) state.previewArtifactCounts = data.counts
          if (!state.sseCatchingUp && !state.a3PopoverOpen) {
            state.artifactFreshDot = true
          }
        }
        dispatchXuZhangEvent('xuzhang:artifact-upserted', data)
      },
      onArtifactArchived: (data) => {
        if (!data || typeof data !== 'object') return
        if (data.projectId && data.projectId === getPreviewProjectId()) {
          const list = Array.isArray(state.previewArtifacts) ? state.previewArtifacts : []
          state.previewArtifacts = list.filter(
            (a) => a && (!data.artifactId || a.id !== data.artifactId) && (!data.fileId || a.fileId !== data.fileId),
          )
          if (data.counts) state.previewArtifactCounts = data.counts
        }
        dispatchXuZhangEvent('xuzhang:artifact-archived', data)
      },
      onMeetingSessionUpdated: (data) => {
        if (data && typeof data === 'object') dispatchXuZhangEvent('xuzhang:meeting-session-updated', data)
      },
      onMeetingChunkTranscribed: (data) => {
        if (data && typeof data === 'object') dispatchXuZhangEvent('xuzhang:meeting-chunk-transcribed', data)
      },
      onMeetingSessionFinalized: (data) => {
        if (data && typeof data === 'object') {
          dispatchXuZhangEvent('xuzhang:meeting-session-finalized', data)
          scheduleMetaRefresh({ syncEvents: true })
        }
      },
      onEvent: (evt) => {
        const applied = applyIncomingProjectEvent(evt)
        if (!applied.added) return
        const v5StreamActive = isV5StreamActiveNow()
        const v5Active = isV5ShellActiveNow()
        const needsLegacyTimeline = !v5StreamActive && (!applied.isNonChat || !v5Active)
        scheduleSseUiRender({
          needsLegacyTimeline,
          needsTeamOps: !v5Active,
          needsFrontdesk: true,
          needsFallbackCheck: true,
        })
        if (applied.needsMetaRefresh && !applied.isFileUpdated) {
          if (state.sseCatchingUp) {
            catchupHadSubstantiveEvent = true
            if (evt.payload?.kind === 'annotation_resolution') {
              catchupNeedsSyncEvents = true
            }
          } else {
            scheduleMetaRefresh({ syncEvents: evt.payload?.kind === 'annotation_resolution' })
          }
        }
      },
      onSseSynced: (data) => {
        const syncedSeq = Number(data?.lastSeq)
        if (Number.isFinite(syncedSeq) && syncedSeq > state.lastSeq) {
          state.lastSeq = syncedSeq
          state.closeSse?.updateCursor?.(state.lastSeq)
        }
        const wasCatchingUp = Boolean(state.sseCatchingUp)
        const hadSubstantive = catchupHadSubstantiveEvent
        const needsSyncEvents = catchupNeedsSyncEvents
        const filePayloads = catchupFileUpdatedPayloads
        resetCatchupState({ clearFlag: true })
        state.awaitingFrontdesk = computeFrontdeskWaiting(state.events, false, state.activeProject)
        if (!state.awaitingFrontdesk) {
          state.coordinatorReceiptState = null
        }
        if (wasCatchingUp) {
          scheduleV5StateSync({
            kind: 'sse_synced',
            projectId,
            lastSeq: state.lastSeq,
          })
          scheduleSseUiRender({
            needsLegacyTimeline: !isV5StreamActiveNow(),
            needsTeamOps: !isV5ShellActiveNow(),
            needsFrontdesk: true,
            needsFallbackCheck: true,
          })
          if (hadSubstantive) {
            scheduleMetaRefresh({
              syncEvents: needsSyncEvents,
              fileUpdatedPayloads: filePayloads,
            })
          }
        }
      },
      onAnnotationEvent: (data) => {
        if (data && data.projectId === state.activeProjectId && data.annotation) {
          upsertProjectAnnotation(data.annotation)
          ctx.workspaceCanvas?.upsertAnnotation(data.annotation)
          ctx.renderComposerStagedBar()
          ctx.renderTimeline()
        }
      },
      onStudioStatus: (data) => {
        if (data && data.projectId === state.activeProjectId) {
          const prevStudioState = state.studioStatus?.state
          state.studioStatus = data.studioStatus || null
          if (state.activeProject) {
            state.activeProject.studioStatus = state.studioStatus
          }
          hydrateStudioSpecialistsIntoV5State(state.studioStatus)
          scheduleV5StateSync({
            kind: 'studio_status',
            projectId: data.projectId,
          })
          if (
            !state.sseCatchingUp &&
            prevStudioState === 'running' &&
            state.studioStatus?.state === 'idle' &&
            (state.activeSpace === 'personal' || isPreviewDetachedFromChat())
          ) {
            emitCrossProjectNotification({
              id: `cpn_done_${data.projectId}_${Date.now()}`,
              projectId: data.projectId,
              projectTitle: state.activeProject?.title || '主对话工程',
              summary: `《${state.activeProject?.title || '主对话工程'}》后台生成已完成`,
              targetView: 'doc',
              kind: 'completed',
            })
          }
          if (data.studioStatus?.coordinatorStage && state.awaitingFrontdesk) {
            state.coordinatorReceiptState = {
              ...(state.coordinatorReceiptState || {}),
              stage: data.studioStatus.coordinatorStage,
              active: true,
              startedAt: state.coordinatorReceiptState?.startedAt || new Date().toISOString(),
            }
          }
          if (typeof ctx.syncWorkroomPhaseBadge === 'function') {
            ctx.syncWorkroomPhaseBadge(state.activeProject)
          } else {
            const phaseEl = el('workroom-phase-text')
            if (phaseEl && state.activeProject) {
              phaseEl.textContent = deriveStageDisplayLabel(state.definition, state.activeProject, state.activeFiles)
            }
          }
          if (!isV5StreamActiveNow()) {
            renderStudioStrip(el('studio-status-strip'), {
              project: state.activeProject,
              definition: state.definition,
              studioStatus: state.studioStatus,
              onOpenProgress: () => ctx.openStudioProgressDrawer('project'),
            })
            ctx.financeStorefront?.adaptWorkroomChrome({
              project: state.activeProject,
              studioStatus: state.studioStatus,
            })
            const teamState = ctx.renderTeamOpsSurfaces?.()
            syncL1InlineStatusInPlace(teamState)
            ctx.renderCurrentStudioDrawer()
          } else {
            if (state.activeLeftTab === 'swarm') {
              ctx.renderTeamOpsSurfaces?.()
            }
            if (ctx.isStudioDrawerOpen?.()) {
              ctx.renderCurrentStudioDrawer()
            }
          }
          ensureFallbackPolling()
        }
      },
      onUsageStatus: (data) => {
        if (data && data.projectId === state.activeProjectId && data.usageSummary) {
          const wasBlocked = isProjectQuotaBlocked(state.activeProject)
          state.usageSummary = data.usageSummary
          if (state.activeProject) {
            state.activeProject.usageSummary = data.usageSummary
          }
          const nowBlocked = isProjectQuotaBlocked(state.activeProject)
          ctx.renderWorkroomChrome()
          if (wasBlocked !== nowBlocked) {
            ctx.renderTimeline()
          }
        }
      },
    })
    ensureFallbackPolling()
  }

  function applyProjectDetailToState(detail, { masterDoc = null, readme = null } = {}) {
    const proj = detail.project
    const pid = proj?.id || state.activeProjectId
    loadedProjectId = pid || null
    loadedProjectObj = proj || null
    syncChatAndPreviewProject({
      project: proj,
      files: detail.files || [],
      folders: Array.isArray(detail.folders) ? detail.folders : undefined,
      externalRefs: Array.isArray(detail.externalRefs) ? detail.externalRefs : undefined,
      trashCount: detail.trashCount !== undefined ? detail.trashCount : undefined,
      annotations: Array.isArray(detail.annotations) ? detail.annotations : [],
      masterDoc: masterDoc?.available ? masterDoc : null,
    })
    setActiveSpace('repo')
    if (Array.isArray(detail.artifacts)) {
      state.previewArtifacts = detail.artifacts
      state.previewArtifactCounts = detail.artifactCounts || null
      state.previewArtifactConfig = detail.artifactConfig || null
    }
    state.activeReadme = readme && typeof readme.markdown === 'string' ? readme : null
    state.events = Array.isArray(detail.events) ? [...detail.events] : []
    const detailLastEventSeq = Number(detail.lastEventSeq ?? proj?.lastEventSeq ?? 0)
    const maxLoadedSeq = state.events.reduce((max, e) => Math.max(max, Number(e?.seq) || 0), 0)
    state.lastSeq = Math.max(
      Number.isFinite(detailLastEventSeq) ? detailLastEventSeq : 0,
      maxLoadedSeq,
    )
    state.hasOlderEvents = Boolean(detail.hasOlderEvents)
    state.oldestLoadedSeq =
      typeof detail.oldestLoadedSeq === 'number' && Number.isFinite(detail.oldestLoadedSeq)
        ? detail.oldestLoadedSeq
        : state.events.length > 0 && typeof state.events[0]?.seq === 'number'
          ? state.events[0].seq
          : null
    state.sseCatchingUp = false
    state.studioStatus = proj?.studioStatus || null
    state.usageSummary = proj?.usageSummary || null
    hydrateV5EventsBatch(state.events, state.studioStatus)
    state.awaitingFrontdesk = computeFrontdeskWaiting(state.events, false, state.activeProject)
    state.coordinatorReceiptState = null
    state.liveOpsExpanded = false
    ctx.teamBoardKit?.reset?.()

    ctx.workspaceCanvas?.setProjectContext?.({
      definition: state.definition,
      project: state.previewProject,
      chatProjectId: state.chatProjectId,
      isExplicitOperator: Boolean(state.me?.isExplicitOperator),
      files: state.previewFiles,
      events: state.events,
      sharedSpaces: state.sharedSpaces,
      annotations: state.previewAnnotations,
      annotationPresets: state.definition?.annotationPresets,
      masterDoc: state.previewMasterDoc || { available: false },
    })
  }

  function renderOpenedWorkroom(projectId, detail, openOpts = {}) {
    if (openOpts?.suspendAutoCanvasLoad) {
      ctx.v5Integration?.setSuspendAutoCanvasLoad?.(true)
    }
    ctx.enterWorkroomLayer?.()
    ctx.setViewMode?.('workroom')
    ctx.syncBrowserUrl?.({ layer: 'workroom', viewMode: 'workroom', projectId })
    ctx.renderWorkroomChrome?.()
    ctx.renderComposerStagedBar?.()
    ctx.renderTimeline?.()
    ctx.refreshAccountAndProjectDrawers?.()
    ctx.v5Integration?.sync?.()
    connectWorkroomSse(projectId)

    // On desktop (legacy V4 / non-V5 recipes only), auto-open linked Master Doc or latest deliverable
    if (!isV5ShellActiveNow() && typeof window !== 'undefined' && window.innerWidth >= 1024 && !ctx.workspaceCanvas?.isOpen?.()) {
      const starterFileId = detail.project?.intakeData?.starterTemplateFileId
      const defaultTarget =
        ctx.workspaceCanvas?.getDefaultOpenFile?.() ||
        (starterFileId ? state.activeFiles.find((f) => f.id === starterFileId) : null)
      const primaryFilenames = state.definition?.canvasPolicy?.primaryArtifactFilenames || []
      const autoOpenPlugin =
        Boolean(state.definition?.canvasPolicy?.autoOpenOnDesktop) &&
        Boolean(state.definition?.canvasPluginId) &&
        state.definition?.canvasPluginId !== 'doc-canvas'
      if (
        defaultTarget &&
        (defaultTarget.isVirtualMasterDoc ||
          starterFileId ||
          defaultTarget.area === 'deliverables' ||
          primaryFilenames.includes(defaultTarget.filename) ||
          (autoOpenPlugin && (defaultTarget.area === 'inputs' || defaultTarget.isVirtualOpsCanvas)))
      ) {
        void ctx.openFileInWorkspaceCanvas?.(defaultTarget)
      } else if (
        state.definition?.canvasPluginId !== 'ops-canvas' &&
        countVisibleProjectFiles(state.activeFiles) > 0
      ) {
        // Project already has input files but no deliverable/master-doc yet -> open the Zero-Compute Visual Overview Dashboard
        ctx.workspaceCanvas?.openEmptyProjectPreview?.(state.previewProject || state.activeProject)
        ctx.renderCanvasProjectTabs?.()
      }
    }
  }

  function lazyHydrateMasterDocAndReadme(projectId, seq, { skipMasterDoc = false, skipReadme = false } = {}) {
    if (!projectId || (skipMasterDoc && skipReadme)) return
    void Promise.all([
      skipMasterDoc ? Promise.resolve(undefined) : safeFetchMasterDoc(projectId),
      skipReadme ? Promise.resolve(undefined) : safeFetchProjectReadme(projectId),
    ]).then(([masterDoc, readme]) => {
      if (seq !== openProjectSeq || getPreviewProjectId() !== projectId) return
      let changed = false
      if (masterDoc !== undefined) {
        const nextMaster = masterDoc?.available ? masterDoc : null
        if (state.previewMasterDoc?.docId !== nextMaster?.docId || state.previewMasterDoc?.version !== nextMaster?.version || Boolean(state.previewMasterDoc) !== Boolean(nextMaster)) {
          state.previewMasterDoc = nextMaster
          changed = true
        }
      }
      if (readme !== undefined) {
        const nextReadme = readme && typeof readme.markdown === 'string' ? readme : null
        if (state.activeReadme?.version !== nextReadme?.version || state.activeReadme?.markdown !== nextReadme?.markdown) {
          state.activeReadme = nextReadme
          changed = true
        }
      }
      const cached = projectDetailCache.get(projectId)
      if (cached && cached.ownerSubject === getCacheOwnerSubject()) {
        if (masterDoc !== undefined) cached.masterDoc = masterDoc?.available ? masterDoc : null
        if (readme !== undefined) cached.readme = readme && typeof readme.markdown === 'string' ? readme : null
      }
      if (changed) {
        ctx.workspaceCanvas?.setProjectContext?.({
          definition: state.definition,
          project: state.previewProject,
          chatProjectId: state.chatProjectId,
          isExplicitOperator: Boolean(state.me?.isExplicitOperator),
          files: state.previewFiles,
          events: state.events,
          sharedSpaces: state.sharedSpaces,
          annotations: state.previewAnnotations,
          annotationPresets: state.definition?.annotationPresets,
          masterDoc: state.previewMasterDoc || { available: false },
        })
        ctx.v5Integration?.sync?.()
      }
    }).catch(() => {})
  }

  function refreshCachedProjectInBackground(projectId, seq) {
    void api.getProjectDetail(projectId).then((detail) => {
      if (seq !== openProjectSeq || getChatProjectId() !== projectId || !detail?.project) return
      const freshEvents = Array.isArray(detail.events) ? detail.events : []
      const mergedBySeq = new Map()
      for (const evt of freshEvents) {
        if (evt && typeof evt.seq === 'number') mergedBySeq.set(evt.seq, evt)
      }
      for (const evt of state.events || []) {
        if (evt && typeof evt.seq === 'number' && !mergedBySeq.has(evt.seq)) {
          mergedBySeq.set(evt.seq, evt)
        }
      }
      const mergedEvents = [...mergedBySeq.values()].sort((a, b) => a.seq - b.seq)
      loadedProjectId = projectId
      loadedProjectObj = detail.project
      state.chatProject = detail.project
      state.activeProject = detail.project
      state.activeFiles = detail.files || []
      if (Array.isArray(detail.annotations)) state.annotations = detail.annotations
      if (!isPreviewDetachedFromChat()) {
        state.previewProject = detail.project
        state.previewFiles = state.activeFiles
        state.previewAnnotations = state.annotations
        if (Array.isArray(detail.folders)) state.previewFolders = detail.folders
        if (Array.isArray(detail.externalRefs)) state.previewExternalRefs = detail.externalRefs
        if (detail.trashCount !== undefined) state.previewTrashCount = Math.max(0, Number(detail.trashCount) || 0)
        if (Array.isArray(detail.artifacts)) {
          state.previewArtifacts = detail.artifacts
          state.previewArtifactCounts = detail.artifactCounts || null
          state.previewArtifactConfig = detail.artifactConfig || null
        }
      }
      state.events = mergedEvents
      const detailLastEventSeq = Number(detail.lastEventSeq ?? detail.project?.lastEventSeq ?? 0)
      const maxSeq = mergedEvents.reduce((m, e) => Math.max(m, Number(e?.seq) || 0), 0)
      state.lastSeq = Math.max(state.lastSeq, Number.isFinite(detailLastEventSeq) ? detailLastEventSeq : 0, maxSeq)
      state.closeSse?.updateCursor?.(state.lastSeq)
      state.hasOlderEvents = Boolean(detail.hasOlderEvents)
      state.oldestLoadedSeq =
        typeof detail.oldestLoadedSeq === 'number' && Number.isFinite(detail.oldestLoadedSeq)
          ? detail.oldestLoadedSeq
          : mergedEvents.length > 0 && typeof mergedEvents[0]?.seq === 'number'
            ? mergedEvents[0].seq
            : null
      state.studioStatus = detail.project?.studioStatus || null
      state.usageSummary = detail.project?.usageSummary || null
      hydrateV5EventsBatch(state.events, state.studioStatus)
      state.awaitingFrontdesk = computeFrontdeskWaiting(state.events, ctx.sendingMessage, state.activeProject)
      if (!state.awaitingFrontdesk) state.coordinatorReceiptState = null
      saveProjectSnapshot(projectId, {
        ...detail,
        events: state.events,
        lastEventSeq: state.lastSeq,
        oldestLoadedSeq: state.oldestLoadedSeq,
      })
      ctx.renderWorkroomChrome?.()
      ctx.renderTimeline?.()
      ctx.v5Integration?.sync?.()
    }).catch(() => {})
  }

  async function openProject(projectId, openOpts = {}) {
    const seq = ++openProjectSeq
    if (ctx.workspaceCanvas?.hasUnsavedChanges?.()) {
      await ctx.workspaceCanvas.flushUnsavedDraft()
      if (seq !== openProjectSeq) return false
    }
    captureCurrentProjectSnapshot(projectId)
    ctx.cancelInlineProjectRename?.()
    cancelPendingSessionCoalescers()
    state.closeSse?.()
    state.closeSse = null
    stopActiveVoicePlayback()

    state.activeProjectId = projectId
    state.chatProjectId = projectId
    state.previewProjectId = projectId
    state.previewLimitError = null
    ctx.seenTimelineProjectId = null
    ctx.seenTimelineEventKeys?.clear?.()
    rememberActiveProjectId(projectId)
    state.composerPendingFiles = []
    ctx.clearComposerQuote?.()
    ctx.renderComposerAttachments?.()
    ctx.showBanner?.('')

    const prefetched = openOpts?.prefetched || null
    const hasPrefetchedDetail = Boolean(prefetched?.detail?.project?.id === projectId)
    if (hasPrefetchedDetail) {
      state.projectSwitchingId = null
      const masterDoc = prefetched.masterDoc?.available === true ? prefetched.masterDoc : null
      const readme = typeof prefetched.readme?.markdown === 'string' ? prefetched.readme : null
      applyProjectDetailToState(prefetched.detail, { masterDoc, readme })
      saveProjectSnapshot(projectId, {
        ...prefetched.detail,
        masterDoc: 'masterDoc' in prefetched ? masterDoc : undefined,
        readme: 'readme' in prefetched ? readme : undefined,
      })
      renderOpenedWorkroom(projectId, prefetched.detail, openOpts)
      lazyHydrateMasterDocAndReadme(projectId, seq, {
        skipMasterDoc: 'masterDoc' in prefetched,
        skipReadme: 'readme' in prefetched,
      })
      return true
    }

    const cachedSnap = openOpts?.skipCache ? null : getCachedProjectSnapshot(projectId)
    if (cachedSnap) {
      state.projectSwitchingId = null
      applyProjectDetailToState(cachedSnap, {
        masterDoc: cachedSnap.masterDoc || null,
        readme: cachedSnap.readme || null,
      })
      renderOpenedWorkroom(projectId, cachedSnap, openOpts)
      refreshCachedProjectInBackground(projectId, seq)
      lazyHydrateMasterDocAndReadme(projectId, seq, {
        skipMasterDoc: cachedSnap.masterDoc !== undefined,
        skipReadme: cachedSnap.readme !== undefined,
      })
      return true
    }

    // Uncached project: paint instant inline loading placeholder inside centered stream before awaiting detail!
    const knownProj = (state.projects || []).find((p) => p?.id === projectId) || { id: projectId, title: '' }
    loadedProjectId = null
    loadedProjectObj = null
    state.projectSwitchingId = projectId
    syncChatAndPreviewProject({ project: knownProj, files: [], annotations: [], masterDoc: null })
    setActiveSpace('repo')
    state.activeReadme = null
    state.events = []
    state.lastSeq = 0
    state.hasOlderEvents = false
    state.oldestLoadedSeq = null
    state.sseCatchingUp = false
    state.studioStatus = knownProj?.studioStatus || null
    state.usageSummary = knownProj?.usageSummary || null
    hydrateV5EventsBatch([], state.studioStatus)
    state.awaitingFrontdesk = false
    state.coordinatorReceiptState = null
    ctx.enterWorkroomLayer?.()
    ctx.setViewMode?.('workroom')
    ctx.syncBrowserUrl?.({ layer: 'workroom', viewMode: 'workroom', projectId })
    ctx.v5Integration?.sync?.()

    let detail
    try {
      detail = await api.getProjectDetail(projectId)
    } catch (err) {
      if (seq === openProjectSeq) {
        state.projectSwitchingId = null
        ctx.v5Integration?.sync?.()
      }
      throw err
    }
    if (seq !== openProjectSeq) return false

    state.projectSwitchingId = null
    applyProjectDetailToState(detail, { masterDoc: null, readme: null })
    saveProjectSnapshot(projectId, {
      ...detail,
      lastEventSeq: state.lastSeq,
      oldestLoadedSeq: state.oldestLoadedSeq,
    })
    renderOpenedWorkroom(projectId, detail, openOpts)
    lazyHydrateMasterDocAndReadme(projectId, seq)
    return true
  }

  async function executeRefreshActiveProjectMeta({
    syncEvents = false,
    fileUpdatedPayloads = [],
  } = {}) {
    const chatPid = getChatProjectId()
    if (!chatPid) return
    const prevUnlocked = Boolean(state.activeProject?.uploadUnlocked)
    const prevBlocked = isProjectQuotaBlocked(state.activeProject)
    const wasConsult = state.activeProject?.workflowMode === 'consult'

    const detail = await api.getProjectDetail(chatPid)
    // Guard against stale async responses after the user switched to another project
    if (getChatProjectId() !== chatPid) return

    state.chatProject = detail.project
    state.activeProject = detail.project
    state.activeFiles = detail.files || []
    if (Array.isArray(detail.annotations)) {
      state.annotations = detail.annotations
    }
    if (!isPreviewDetachedFromChat()) {
      state.previewProject = detail.project
      state.previewFiles = state.activeFiles
      state.previewAnnotations = state.annotations
      if (Array.isArray(detail.folders)) state.previewFolders = detail.folders
      if (Array.isArray(detail.externalRefs)) state.previewExternalRefs = detail.externalRefs
      if (detail.trashCount !== undefined) {
        state.previewTrashCount = Math.max(0, Number(detail.trashCount) || 0)
      }
      if (Array.isArray(detail.artifacts)) {
        state.previewArtifacts = detail.artifacts
        if (detail.artifactCounts) state.previewArtifactCounts = detail.artifactCounts
      }
    }
    if (detail.project?.studioStatus) {
      state.studioStatus = detail.project.studioStatus
      hydrateStudioSpecialistsIntoV5State(state.studioStatus)
    }
    state.usageSummary = detail.project?.usageSummary || null
    const nowBlocked = isProjectQuotaBlocked(state.activeProject)

    const updatedFilePayloads = Array.isArray(fileUpdatedPayloads) ? [...fileUpdatedPayloads] : []
    if (syncEvents && Array.isArray(detail.events)) {
      let added = false
      for (const evt of detail.events) {
        if (insertEventOrdered(evt)) {
          hydrateV5EventIntoState(evt)
          added = true
          if (evt.payload?.kind === 'coordinator_receipt') {
            state.coordinatorReceiptState = {
              ...evt.payload,
              active: true,
              startedAt: state.coordinatorReceiptState?.startedAt || evt.createdAt,
            }
          } else if (evt.payload?.kind === 'file_updated' && evt.payload?.fileId) {
            ctx.workspaceCanvas?.invalidateBufferCache?.([
              evt.payload.fileId,
              evt.payload.previousFileId,
            ])
            updatedFilePayloads.push(evt.payload)
          }
        }
      }
      const detailLastEventSeq = Number(detail.lastEventSeq ?? detail.project?.lastEventSeq ?? 0)
      if (added || (Number.isFinite(detailLastEventSeq) && detailLastEventSeq > state.lastSeq)) {
        const lastEvt = state.events[state.events.length - 1]
        const maxEvtSeq = lastEvt && typeof lastEvt.seq === 'number' ? lastEvt.seq : 0
        state.lastSeq = Math.max(
          state.lastSeq,
          maxEvtSeq,
          Number.isFinite(detailLastEventSeq) ? detailLastEventSeq : 0,
        )
        state.closeSse?.updateCursor?.(state.lastSeq)
        if (added) {
          ctx.renderTimeline()
        }
      }
      state.awaitingFrontdesk = computeFrontdeskWaiting(state.events, ctx.sendingMessage, state.activeProject)
      if (!state.awaitingFrontdesk) {
        state.coordinatorReceiptState = null
      }
    }
    if (
      state.activeProject?.status === 'completed' ||
      state.activeProject?.status === 'cancelled'
    ) {
      state.awaitingFrontdesk = false
      state.coordinatorReceiptState = null
    }

    if (wasConsult && !prevUnlocked && detail.project?.uploadUnlocked) {
      ctx.showBanner('上传通道已开启，您现在可以随时上传项目文件或补充材料。', 'ok')
    }

    ctx.renderWorkroomChrome()
    loadedProjectId = chatPid
    loadedProjectObj = detail.project
    saveProjectSnapshot(chatPid, {
      ...detail,
      files: state.activeFiles,
      annotations: state.annotations,
      events: state.events,
      lastEventSeq: state.lastSeq,
      hasOlderEvents: state.hasOlderEvents,
      oldestLoadedSeq: state.oldestLoadedSeq,
    })
    const notifiedFileIds = new Set()
    for (const fp of updatedFilePayloads) {
      const key = `${fp?.fileId || ''}:${fp?.version || ''}`
      if (notifiedFileIds.has(key)) continue
      notifiedFileIds.add(key)
      ctx.workspaceCanvas?.notifyFileUpdated?.(fp)
    }
    if (prevBlocked !== nowBlocked) {
      ctx.renderTimeline()
    }
    await Promise.all([ctx.refreshCreditsAndSync(), ctx.refreshProjectsOnly()])
    reconcileCrossProjectCompletions(state.projects)
  }

  async function refreshActiveProjectMeta({
    syncEvents = false,
    fileUpdatedPayloads = [],
  } = {}) {
    if (!getChatProjectId()) return
    // Cancel any queued debounce timer since we are running or coalescing onto an active refresh now
    if (metaRefreshDebounceTimer) {
      clearTimeout(metaRefreshDebounceTimer)
      metaRefreshDebounceTimer = null
    }
    const mergedPayloads = Array.isArray(fileUpdatedPayloads) ? [...fileUpdatedPayloads] : []
    if (pendingMetaRefresh) {
      if (pendingMetaRefresh.syncEvents) syncEvents = true
      mergedPayloads.push(...pendingMetaRefresh.fileUpdatedPayloads)
      pendingMetaRefresh = null
    }

    if (metaRefreshInFlightPromise) {
      pendingMetaRefresh = {
        syncEvents: Boolean(syncEvents),
        fileUpdatedPayloads: mergedPayloads,
      }
      return metaRefreshInFlightPromise
    }

    metaRefreshInFlightPromise = (async () => {
      let nextOpts = { syncEvents: Boolean(syncEvents), fileUpdatedPayloads: mergedPayloads }
      try {
        while (nextOpts) {
          await executeRefreshActiveProjectMeta(nextOpts)
          if (pendingMetaRefresh && getChatProjectId()) {
            nextOpts = pendingMetaRefresh
            pendingMetaRefresh = null
          } else {
            nextOpts = null
          }
        }
      } finally {
        metaRefreshInFlightPromise = null
      }
    })()

    return metaRefreshInFlightPromise
  }

  async function handleRespondCard(cardId, payload) {
    const res = await api.respondToCard(state.activeProjectId, cardId, payload)
    if (res.event && insertEventOrdered(res.event)) {
      state.lastSeq = Math.max(state.lastSeq, res.event.seq)
    }
    if (payload.action === 'approve' || payload.action === 'submit' || payload.action === 'request_changes') {
      state.awaitingFrontdesk = true
    }
    ctx.renderTimeline()
    await refreshActiveProjectMeta()
    if (
      state.activeProject?.status === 'completed' ||
      state.activeProject?.status === 'cancelled'
    ) {
      state.awaitingFrontdesk = false
      state.coordinatorReceiptState = null
      ctx.renderTimeline()
    }
    ctx.refreshFrontdeskIndicator()
    ensureFallbackPolling()
    if (payload.action === 'commit_vault') {
      const vaultRes = await api.listVaultProfiles()
      state.vaultProfiles = vaultRes.profiles || []
      ctx.refreshAccountAndProjectDrawers()
    }
    return res
  }

  async function handleDevSimulatedCheckout({ projectId, cardId, paymentMethod }) {
    const res = await api.devSimulatedCheckout({ projectId, cardId, paymentMethod })
    if (res.project) {
      const wasLocked = isUploadLocked(state.activeProject)
      state.activeProject = res.project
      if (wasLocked && res.project.uploadUnlocked) {
        ctx.showBanner('付款已确认，文件上传通道现已解锁。', 'ok')
      }
    }
    if (res.event && insertEventOrdered(res.event)) {
      state.lastSeq = Math.max(state.lastSeq, res.event.seq)
    }
    state.awaitingFrontdesk = true
    ctx.renderTimeline()
    await refreshActiveProjectMeta()
    ctx.showToast('付款确认成功，上传通道已为您开启')
    return res
  }

  async function handleEpayPayForCard({ projectId, cardId, amountYuan, paymentType }) {
    const res = await api.createTopUpOrder({ amountYuan, paymentType })
    if (!api.isSafeRedirectUrl(res.checkoutUrl)) {
      throw new Error('支付网关返回了无效的跳转地址')
    }
    try {
      sessionStorage.setItem(
        'ar_pending_card_approve',
        JSON.stringify({ projectId, cardId, createdAt: Date.now() }),
      )
    } catch {
      // ignore storage errors
    }
    window.location.assign(res.checkoutUrl)
  }

  return {
    createOrGetConsultProject,
    handleActiveProjectLimitError,
    switchPreviewProject,
    switchPreviewSpace,
    refreshPersonalSpaceFiles,
    handleCanvasFocusEvent,
    handleNetworkStatusChange,
    emitCrossProjectNotification,
    reconcileCrossProjectCompletions,
    handleArchiveProject,
    handleUnarchiveProject,
    startNewPreviewProjectFromStrip,
    stopFallbackPolling,
    syncL1InlineStatusInPlace,
    ensureFallbackPolling,
    applyIncomingProjectEvent,
    connectWorkroomSse,
    openProject,
    clearProjectDetailCache: () => { projectDetailCache.clear(); loadedProjectId = null; loadedProjectObj = null },
    refreshActiveProjectMeta,
    handleRespondCard,
    handleDevSimulatedCheckout,
    handleEpayPayForCard,
  }
}
