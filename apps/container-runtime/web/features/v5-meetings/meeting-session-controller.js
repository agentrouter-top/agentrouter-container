// Headless Meeting Capture Session Controller (`web/features/v5-meetings/meeting-session-controller.js`).
// Coordinates audio capture, IndexedDB spooling, REST API, SSE live updates, crash recovery,
// direct audio file import, bookmarks, `beforeunload` protection, and Frontdesk handoff.

import { generateIdempotencyKey } from '../../modules/api.js'
import { prewarmAudioContext } from '../v5-stream/voice-pcm-capture.js'
import * as meetingsApi from './api-meetings.js'
import { createMeetingAudioEngine } from './meeting-audio-engine.js'
import {
  AMPLITUDE_BAR_COUNT,
  createInitialMeetingState,
  defaultMeetingTitle,
  extractMissingChunkSeqs,
  formatMeetingDuration,
  makeInitialAmplitudeBars,
  mapMeetingErrorMessage,
  mergeMeetingSegments,
  normalizeMeetingSegments,
  pickRecoverableCandidate,
  runDirectAudioImport,
  triggerLocalBlobDownload,
  validateAudioImportFile,
} from './meeting-helpers.js'
import { createMeetingIdbSpool } from './meeting-idb-spool.js'

export { AMPLITUDE_BAR_COUNT, formatMeetingDuration, mapMeetingErrorMessage }

export function createMeetingSessionController({
  win = null,
  doc = null,
  api = meetingsApi,
  fetchImpl = null,
  indexedDB = undefined,
  audioEngineFactory = createMeetingAudioEngine,
  spoolFactory = createMeetingIdbSpool,
  onToast = null,
  onFinalized = null,
  onHandoff = null,
} = {}) {
  const w = win || (typeof window !== 'undefined' ? window : null)
  const d = doc || (typeof document !== 'undefined' ? document : null)
  const reqOpts = fetchImpl ? { fetchImpl } : {}

  const listeners = new Set()
  let engine = null
  let clockTimer = null
  let ampTimer = null
  let finalizePollTimer = null
  let beforeUnloadBound = false
  let destroyed = false
  let latestRawLevel = 0
  let lastLevelNotifyAt = 0
  let importRunId = 0

  const state = createInitialMeetingState()

  const spool = spoolFactory({
    win: w, indexedDB,
    uploadChunkFn: async (rec) => {
      await api.uploadMeetingChunk(rec.projectId, rec.sessionId, rec.seq, rec.wavBlob, {
        mimeType: rec.mimeType || 'audio/wav', idempotencyKey: rec.idempotencyKey, sha256: rec.sha256,
        durationMs: rec.durationMs, offsetMs: rec.offsetMs, peakRms: rec.peakRms,
        sampleRate: rec.sampleRate, channels: rec.channels, ...reqOpts,
      })
    },
    syncBookmarkFn: async (bm) => {
      await api.addMeetingBookmark(bm.projectId, bm.sessionId, {
        offsetMs: bm.offsetMs, tag: bm.tag, note: bm.note, idempotencyKey: bm.idempotencyKey,
      }, reqOpts)
    },
    onSyncStateChange: (summary) => {
      state.syncState = {
        online: Boolean(summary.online), pendingCount: Number(summary.pendingCount || 0),
        uploadingCount: Number(summary.uploadingCount || 0), retryingCount: Number(summary.retryingCount || 0),
        hasUnsynced: Boolean(summary.hasUnsynced),
      }
      syncBeforeUnloadGuard(); notify()
    },
    onQuotaWarning: () => onToast?.('浏览器本地空间不足，建议及时结束并保存当前录音', 'warn'),
  })

  const getSnapshot = () => ({
    ...state,
    amplitudeBars: [...state.amplitudeBars],
    segments: [...state.segments],
    bookmarks: [...state.bookmarks],
    syncState: { ...state.syncState },
    importState: { ...state.importState },
    finalizedInfo: state.finalizedInfo ? { ...state.finalizedInfo } : null,
    recoverable: state.recoverable ? { ...state.recoverable } : null,
  })

  function notify() {
    if (destroyed) return
    const snap = getSnapshot()
    for (const fn of listeners) { try { fn(snap) } catch { /* ignore */ } }
  }

  const needsUnloadGuard = () =>
    ['recording', 'paused', 'importing'].includes(state.phase) || state.syncState.hasUnsynced

  function handleBeforeUnload(e) {
    if (needsUnloadGuard()) { e.preventDefault?.(); e.returnValue = '' }
  }

  function syncBeforeUnloadGuard() {
    if (!w?.addEventListener) return
    const want = needsUnloadGuard()
    if (want && !beforeUnloadBound) { w.addEventListener('beforeunload', handleBeforeUnload); beforeUnloadBound = true }
    else if (!want && beforeUnloadBound) { w.removeEventListener('beforeunload', handleBeforeUnload); beforeUnloadBound = false }
  }

  function stopRuntimeTimers() {
    if (clockTimer) { clearInterval(clockTimer); clockTimer = null }
    if (ampTimer) { clearInterval(ampTimer); ampTimer = null }
  }

  function stopFinalizePoller() {
    if (finalizePollTimer) { clearInterval(finalizePollTimer); finalizePollTimer = null }
  }

  function startRuntimeTimers() {
    stopRuntimeTimers()
    clockTimer = setInterval(() => {
      if (state.phase !== 'recording') return
      const engSec = engine ? Math.floor(engine.getElapsedMs() / 1000) : state.elapsedSec + 1
      state.elapsedSec = Math.max(state.elapsedSec + 1, engSec)
      notify()
    }, 1000)
    ampTimer = setInterval(() => {
      if (state.phase !== 'recording') return
      state.amplitudeBars.shift()
      state.amplitudeBars.push(Math.max(4, Math.min(30, Math.round(5 + latestRawLevel * 25))))
      notify()
    }, 450)
  }

  function applySessionDetail(detail, topLevel = null) {
    if (!detail) return
    state.session = detail
    const segs = Array.isArray(detail.segments) ? detail.segments : Array.isArray(topLevel?.segments) ? topLevel.segments : null
    if (segs) state.segments = mergeMeetingSegments(state.segments, segs)
    const bms = Array.isArray(detail.bookmarks) ? detail.bookmarks : Array.isArray(topLevel?.bookmarks) ? topLevel.bookmarks : null
    if (bms) {
      state.bookmarks = bms.map((b) => ({
        id: String(b.id), offsetMs: Math.max(0, Number(b.offsetMs || 0)),
        tag: String(b.tag || 'highlight'), note: String(b.note || ''), createdAt: b.createdAt || '',
      }))
    }
  }

  function completeFinalizedState(info) {
    stopFinalizePoller(); stopRuntimeTimers()
    const ownerProjectId = String(info.projectId || state.session?.projectId || state.projectId || '')
    const ownerProjectTitle = String(info.projectTitle || state.sessionProjectTitle || (ownerProjectId === state.projectId ? state.projectTitle : '') || '')
    state.phase = info.handedOff ? 'handed_off' : 'completed'
    state.collapsed = false; state.sheetOpen = false; state.finalizeFailed = false; state.errorMessage = null
    state.finalizedInfo = {
      sessionId: info.sessionId,
      projectId: ownerProjectId,
      projectTitle: ownerProjectTitle,
      transcriptFileId: info.transcriptFileId || null,
      transcriptPath: info.transcriptPath || '01-原始资料/会议记录/',
      audioFileId: info.audioFileId || null,
      durationSeconds: Number(info.durationSeconds || state.elapsedSec || 0),
      speakerCount: Math.max(1, Number(info.speakerCount || 1)),
      bookmarkCount: Number(info.bookmarkCount ?? state.bookmarks.length),
      handedOff: Boolean(info.handedOff),
    }
    if (info.sessionId) void spool.clearSession(info.sessionId)
    syncBeforeUnloadGuard(); notify()
    onFinalized?.(state.finalizedInfo)
  }

  function completeFromSessionObj(s) {
    completeFinalizedState({
      sessionId: s.id, projectId: s.projectId || state.session?.projectId || state.projectId,
      transcriptFileId: s.transcriptFileId, transcriptPath: s.transcriptPath, audioFileId: s.audioFileId,
      durationSeconds: Math.round(Number(s.actualAudioSeconds || state.elapsedSec)),
      speakerCount: Object.keys(s.speakerMap || {}).length || 1, bookmarkCount: state.bookmarks.length,
      handedOff: s.status === 'handed_off',
    })
  }

  function markFinalizeFailed(errLike) {
    stopFinalizePoller()
    state.finalizeFailed = true
    state.errorMessage = mapMeetingErrorMessage(errLike)
    syncBeforeUnloadGuard()
    onToast?.(state.errorMessage, 'warn')
    notify()
  }

  function startFinalizePoller(projectId, sessionId) {
    stopFinalizePoller()
    finalizePollTimer = setInterval(async () => {
      if (destroyed || state.phase !== 'finalizing' || state.session?.id !== sessionId) { stopFinalizePoller(); return }
      try {
        const res = await api.getMeetingSession(projectId, sessionId, reqOpts)
        const s = res?.session || null
        if (!s || state.phase !== 'finalizing' || state.session?.id !== sessionId) return
        applySessionDetail(s, res)
        if (s.status === 'completed' || s.status === 'handed_off') completeFromSessionObj(s)
        else if (s.status === 'failed') markFinalizeFailed({ message: s.errorMessage })
      } catch { /* wait for next poll or SSE */ }
    }, 3000)
  }

  async function refreshEstimate(projectId = state.projectId, durationSec = 1800) {
    if (!projectId) return null
    try {
      const est = await api.estimateMeetingCost(projectId, { durationSec }, reqOpts)
      if (state.projectId !== projectId) return null
      state.estimate = est; state.enabled = est?.enabled !== false; notify(); return est
    } catch { return null }
  }

  async function scanForRecovery(projectId = state.projectId) {
    if (!projectId || ['recording', 'paused', 'finalizing', 'importing'].includes(state.phase)) return null
    const [localList, serverRes] = await Promise.all([
      spool.listRecoverableSessions(projectId).catch(() => []),
      api.listProjectMeetings(projectId, { status: 'active' }, reqOpts).catch(() => ({ sessions: [] })),
    ])
    if (state.projectId !== projectId || state.phase !== 'idle') return null
    state.recoverable = pickRecoverableCandidate(projectId, localList, serverRes?.sessions)
    notify(); return state.recoverable
  }

  function resetNonLiveProjectState() {
    importRunId += 1
    stopFinalizePoller()
    state.phase = 'idle'
    state.session = null
    state.sessionProjectTitle = ''
    state.segments = []
    state.bookmarks = []
    state.elapsedSec = 0
    state.micLevel = 0
    state.amplitudeBars = makeInitialAmplitudeBars()
    state.silenceWarning = false
    state.interruptedNotice = null
    state.collapsed = false
    state.sheetOpen = false
    state.recoverable = null
    state.finalizedInfo = null
    state.handoffBusy = false
    state.errorMessage = null
    state.finalizeFailed = false
    state.importState = { active: false, filename: '', bytes: 0, progressPct: 0, error: null }
  }

  function setProject(projectId, projectTitle = '') {
    const pid = String(projectId || '').trim()
    const pTitle = String(projectTitle || '').trim()
    if (pTitle) state.projectTitle = pTitle
    if (pTitle && state.session?.projectId === pid) state.sessionProjectTitle = pTitle
    if (pid === state.projectId) return
    if (state.phase === 'recording' || state.phase === 'paused') {
      state.projectId = pid
      state.sheetOpen = false
      syncBeforeUnloadGuard(); notify()
      return
    }
    resetNonLiveProjectState()
    state.projectId = pid
    state.estimate = null
    syncBeforeUnloadGuard(); notify()
    if (pid) { void refreshEstimate(pid); void scanForRecovery(pid) }
  }

  function openLauncher(initialTab = 'live') {
    if (state.phase === 'recording' || state.phase === 'paused') {
      const ownerPid = state.session?.projectId || ''
      if (ownerPid && state.projectId && ownerPid !== state.projectId) {
        onToast?.(`「${state.sessionProjectTitle || '另一项目'}」正在录音中，请先暂停或结束当前录音`, 'info')
        return
      }
      state.collapsed = false
      if (initialTab === 'import') { state.sheetOpen = true; state.sheetTab = 'import' }
      notify(); return
    }
    state.errorMessage = null; state.finalizeFailed = false; state.finalizedInfo = null; state.phase = 'launcher'
    state.sheetTab = initialTab; state.sheetOpen = initialTab === 'import'; notify()
    if (state.projectId && !state.estimate) void refreshEstimate(state.projectId)
  }

  function closeIdlePanels() {
    if (state.sheetOpen) {
      state.sheetOpen = false
      if (state.phase === 'launcher') state.phase = 'idle'
      notify(); return true
    }
    if (['launcher', 'completed', 'handed_off'].includes(state.phase) || (state.phase === 'finalizing' && state.finalizeFailed)) {
      resetNonLiveProjectState()
      syncBeforeUnloadGuard(); notify(); return true
    }
    return false
  }

  function createEngineForSession(projectId, sessionId, { startSeq = 0, initialOffsetMs = 0 } = {}) {
    engine?.destroy?.()
    engine = audioEngineFactory({
      win: w, doc: d,
      chunkDurationSec: state.estimate?.chunkDurationSec || 45,
      silenceAlertSeconds: state.estimate?.silenceAlertSeconds || 10,
      startSeq, initialOffsetMs,
      onChunkReady: async (c) => {
        await spool.spoolChunk({
          projectId, sessionId, seq: c.seq, blob: c.blob, sha256: c.sha256, durationMs: c.durationMs,
          offsetMs: c.offsetMs, peakRms: c.peakRms, sampleRate: c.sampleRate, channels: c.channels, mimeType: c.mimeType,
        })
      },
      onLevel: (level) => {
        latestRawLevel = level; state.micLevel = level
        const now = Date.now()
        if (now - lastLevelNotifyAt >= 110) { lastLevelNotifyAt = now; notify() }
      },
      onSilenceWarning: () => { state.silenceWarning = true; notify() },
      onSilenceCleared: () => { if (state.silenceWarning) { state.silenceWarning = false; notify() } },
      onInterrupted: ({ reason }) => {
        if (state.phase !== 'recording') return
        state.phase = 'paused'; state.silenceWarning = false
        state.interruptedNotice = reason === 'audio_interrupted'
          ? '录音已自动暂停并安全暂存 · 如需锁屏长录，建议用手机录音后直接导入'
          : '麦克风连接已断开，录音已安全暂存，点击继续即可恢复'
        stopRuntimeTimers()
        void spool.saveSessionMeta({ sessionId, projectId, status: 'paused' })
        void api.patchMeetingSession(projectId, sessionId, { action: 'pause' }, reqOpts).catch(() => {})
        notify()
      },
      onError: (err) => { state.errorMessage = mapMeetingErrorMessage(err); notify() },
    })
    return engine
  }

  async function startLiveRecording({ title, projectTitle } = {}) {
    if (state.phase === 'recording' || state.phase === 'paused') return false
    const projectId = state.projectId
    if (!projectId) { onToast?.('请先打开一个项目再开始会议录音', 'warn'); return false }
    const prewarmedCtx = prewarmAudioContext(w)
    state.errorMessage = null; state.finalizeFailed = false; state.interruptedNotice = null
    try {
      let sessionObj = null
      try {
        sessionObj = (await api.createMeetingSession(projectId, {
          sourceKind: 'live_recording', title: title || defaultMeetingTitle(), diarizationMode: 'rolling_overlap',
        }, reqOpts))?.session || null
      } catch (err) {
        if (err?.status === 409 && (err?.details?.existingSessionId || err?.details?.existingSession)) {
          const eid = err.details.existingSessionId || err.details.existingSession?.id
          sessionObj = (await api.getMeetingSession(projectId, eid, reqOpts))?.session || err.details.existingSession
        } else { throw err }
      }
      if (!sessionObj?.id) throw new Error('未能创建会议记录')
      const startSeq = Number(sessionObj.chunkCount || 0)
      const initialOffsetMs = Math.round(Number(sessionObj.actualAudioSeconds || 0) * 1000)
      state.session = { ...sessionObj, projectId: sessionObj.projectId || projectId }
      state.sessionProjectTitle = String(projectTitle || state.projectTitle || '').trim()
      state.recoverable = null; state.finalizedInfo = null
      state.segments = normalizeMeetingSegments(sessionObj.segments)
      state.bookmarks = Array.isArray(sessionObj.bookmarks) ? [...sessionObj.bookmarks] : []
      state.elapsedSec = Math.round(initialOffsetMs / 1000); state.amplitudeBars = makeInitialAmplitudeBars()
      state.silenceWarning = false; state.collapsed = false; state.sheetOpen = false

      const eng = createEngineForSession(projectId, sessionObj.id, { startSeq, initialOffsetMs })
      await eng.start({ prewarmedCtx })
      await spool.saveSessionMeta({ sessionId: sessionObj.id, projectId, title: sessionObj.title, status: 'recording', nextSeq: startSeq, totalOffsetMs: initialOffsetMs })
      state.phase = 'recording'; startRuntimeTimers(); syncBeforeUnloadGuard(); notify()
      return true
    } catch (err) {
      try { prewarmedCtx?.close?.() } catch { /* ignore */ }
      state.errorMessage = mapMeetingErrorMessage(err); onToast?.(state.errorMessage, 'warn'); notify(); return false
    }
  }

  async function togglePause() {
    const projectId = state.session?.projectId || state.projectId
    const sessionId = state.session?.id
    if (!engine || !sessionId) return false
    if (state.phase === 'recording') {
      await engine.pause()
      state.phase = 'paused'; state.silenceWarning = false; state.micLevel = 0; stopRuntimeTimers()
      await spool.saveSessionMeta({ sessionId, projectId, status: 'paused' })
      void api.patchMeetingSession(projectId, sessionId, { action: 'pause' }, reqOpts).catch(() => {})
      notify(); return true
    }
    if (state.phase === 'paused') {
      state.interruptedNotice = null; state.errorMessage = null
      try {
        await engine.resume()
        state.phase = 'recording'; startRuntimeTimers()
        await spool.saveSessionMeta({ sessionId, projectId, status: 'recording' })
        void api.patchMeetingSession(projectId, sessionId, { action: 'resume' }, reqOpts).catch(() => {})
        notify(); return true
      } catch (err) {
        state.errorMessage = mapMeetingErrorMessage(err); onToast?.(state.errorMessage, 'warn'); notify(); return false
      }
    }
    return false
  }

  async function addBookmark(note = '', tag = 'highlight') {
    const projectId = state.session?.projectId || state.projectId
    const sessionId = state.session?.id
    if (!sessionId) return null
    const offsetMs = Math.max(0, Math.round(engine ? engine.getElapsedMs() : state.elapsedSec * 1000))
    const idem = generateIdempotencyKey('mbk')
    const optimistic = { id: idem, offsetMs, tag: tag || 'highlight', note: String(note || '').trim() || '重点时刻', createdAt: new Date().toISOString() }
    state.bookmarks = [...state.bookmarks, optimistic]; notify()
    try {
      await spool.spoolBookmark({ projectId, sessionId, offsetMs, tag: optimistic.tag, note: optimistic.note, idempotencyKey: idem })
      onToast?.(`已标记重点 ${formatMeetingDuration(offsetMs / 1000)}`, 'ok')
    } catch { /* queued locally */ }
    return optimistic
  }

  async function removeBookmark(bookmarkId) {
    const projectId = state.session?.projectId || state.projectId
    const sessionId = state.session?.id
    if (!sessionId || !bookmarkId) return false
    state.bookmarks = state.bookmarks.filter((b) => b.id !== bookmarkId); notify()
    await api.deleteMeetingBookmark(projectId, sessionId, bookmarkId, reqOpts).catch(() => {})
    return true
  }

  async function finalizeActiveSession({ autoHandoff = false } = {}) {
    const projectId = state.session?.projectId || state.projectId
    const sessionId = state.session?.id
    if (!projectId || !sessionId) return false
    stopRuntimeTimers(); state.silenceWarning = false; state.interruptedNotice = null; state.errorMessage = null; state.finalizeFailed = false
    state.phase = 'finalizing'; state.collapsed = false; notify()

    let expectedChunkCount = Number(state.session?.chunkCount || 0)
    if (engine) { expectedChunkCount = Math.max(expectedChunkCount, Number((await engine.stop())?.emittedChunks || 0)); engine = null }
    const flushRes = await spool.flushSession(sessionId)
    if (!flushRes.ok) {
      state.errorMessage = flushRes.offline ? '当前网络中断，录音已安全保存在本地，联网后可一键整理纪要' : '部分录音仍在同步中，请稍候或重试'
      state.recoverable = { sessionId, projectId, title: state.session?.title || '未完成的会议录音', durationSec: state.elapsedSec, chunkCount: expectedChunkCount, unsyncedCount: flushRes.pendingCount, hasLocalBlobs: true, fromServer: true, fromIdb: true }
      state.phase = 'idle'; syncBeforeUnloadGuard(); notify(); return false
    }
    try {
      let res
      try { res = await api.finalizeMeetingSession(projectId, sessionId, { expectedChunkCount, autoHandoff }, reqOpts) }
      catch (finErr) {
        const missing = finErr?.status === 409 ? extractMissingChunkSeqs(finErr) : []
        if (missing.length > 0 && (await spool.requeueMissingSeqs(sessionId, missing)) > 0) {
          await spool.flushSession(sessionId)
          res = await api.finalizeMeetingSession(projectId, sessionId, { expectedChunkCount, autoHandoff }, reqOpts)
        } else { throw finErr }
      }
      if (state.session?.id !== sessionId) return true
      const s = res?.session || state.session
      if (s) applySessionDetail({ ...s, projectId: s.projectId || projectId }, res)
      if (s?.status === 'completed' || s?.status === 'handed_off') completeFromSessionObj(s)
      else if (s?.status === 'failed') markFinalizeFailed({ message: s.errorMessage })
      else startFinalizePoller(projectId, sessionId)
      return true
    } catch (err) { markFinalizeFailed(err); return false }
  }

  async function retryFinalize() {
    const pid = state.session?.projectId || state.projectId
    const sid = state.session?.id
    if (!pid || !sid) return false
    if (state.session?.status === 'failed') {
      state.finalizeFailed = false; state.errorMessage = null; state.phase = 'finalizing'; notify()
      try {
        const res = await api.retryMeetingSession(pid, sid, reqOpts)
        const s = res?.session || state.session
        if (s) applySessionDetail({ ...s, projectId: s.projectId || pid }, res)
        if (s?.status === 'completed' || s?.status === 'handed_off') completeFromSessionObj(s)
        else if (s?.status === 'failed') markFinalizeFailed({ message: s.errorMessage })
        else startFinalizePoller(pid, sid)
        notify(); return true
      } catch (err) { markFinalizeFailed(err); return false }
    }
    return finalizeActiveSession({ autoHandoff: false })
  }

  async function importAudioFile(file) {
    const projectId = state.projectId
    if (!projectId || !file) return false
    const check = validateAudioImportFile(file, state.estimate)
    if (!check.ok) {
      state.importState = { active: false, filename: check.filename, bytes: Number(file.size || 0), progressPct: 0, error: check.error }
      notify(); return false
    }
    const runId = ++importRunId
    state.errorMessage = null; state.finalizeFailed = false; state.finalizedInfo = null; state.phase = 'importing'
    state.sessionProjectTitle = state.projectTitle
    state.importState = { active: true, filename: check.filename, bytes: Number(file.size || 0), progressPct: 12, error: null }
    syncBeforeUnloadGuard(); notify()
    try {
      const sessionObj = await runDirectAudioImport({
        projectId, file, estimate: state.estimate, api, reqOpts, fetchImpl,
        onProgress: (pct, sObj) => {
          if (destroyed || runId !== importRunId || state.projectId !== projectId) return
          if (sObj) state.session = { ...sObj, projectId: sObj.projectId || projectId }
          state.importState.progressPct = pct; notify()
        },
      })
      if (destroyed || runId !== importRunId || state.projectId !== projectId) return true
      state.session = { ...sessionObj, projectId: sessionObj.projectId || projectId }
      state.importState = { active: false, filename: check.filename, bytes: Number(file.size || 0), progressPct: 100, error: null }
      state.phase = 'finalizing'; state.sheetOpen = false; syncBeforeUnloadGuard(); notify()
      startFinalizePoller(projectId, sessionObj.id); return true
    } catch (err) {
      if (destroyed || runId !== importRunId || state.projectId !== projectId) return false
      state.importState = { active: false, filename: check.filename, bytes: Number(file.size || 0), progressPct: 0, error: mapMeetingErrorMessage(err) }
      state.phase = 'launcher'; state.sheetOpen = true; state.sheetTab = 'import'; syncBeforeUnloadGuard(); notify(); return false
    }
  }

  async function resumeRecoverable() {
    const rec = state.recoverable
    if (!rec) return false
    const prewarmedCtx = prewarmAudioContext(w)
    try {
      const detailRes = await api.getMeetingSession(rec.projectId, rec.sessionId, reqOpts).catch(() => null)
      const sObj = detailRes?.session || { id: rec.sessionId, projectId: rec.projectId, title: rec.title, status: 'paused', chunkCount: rec.chunkCount, actualAudioSeconds: rec.durationSec }
      applySessionDetail({ ...sObj, projectId: sObj.projectId || rec.projectId }, detailRes)
      state.sessionProjectTitle = state.projectTitle
      state.recoverable = null; state.elapsedSec = Math.max(rec.durationSec, Math.round(Number(sObj.actualAudioSeconds || 0)))
      const localChunks = await spool.listSessionChunks(rec.sessionId)
      const startSeq = Math.max(Number(sObj.chunkCount || 0), localChunks.reduce((m, c) => Math.max(m, Number(c.seq ?? -1) + 1), 0))
      const eng = createEngineForSession(rec.projectId, rec.sessionId, { startSeq, initialOffsetMs: state.elapsedSec * 1000 })
      await eng.start({ prewarmedCtx })
      state.phase = 'recording'; startRuntimeTimers(); syncBeforeUnloadGuard()
      void spool.pumpUploads(rec.sessionId)
      void api.patchMeetingSession(rec.projectId, rec.sessionId, { action: 'resume' }, reqOpts).catch(() => {})
      notify(); return true
    } catch (err) {
      try { prewarmedCtx?.close?.() } catch { /* ignore */ }
      state.errorMessage = mapMeetingErrorMessage(err); onToast?.(state.errorMessage, 'warn'); notify(); return false
    }
  }

  async function finalizeRecoverable() {
    const rec = state.recoverable
    if (!rec) return false
    state.session = { id: rec.sessionId, projectId: rec.projectId, title: rec.title, chunkCount: rec.chunkCount, actualAudioSeconds: rec.durationSec }
    state.elapsedSec = rec.durationSec; state.recoverable = null
    return finalizeActiveSession({ autoHandoff: false })
  }

  async function exportRecoverableBackup() {
    const targetId = state.recoverable?.sessionId || state.session?.id
    if (!targetId) return false
    const blob = await spool.exportRescueWav(targetId)
    if (!blob) { onToast?.('所有录音已同步至云端，本地无未保存备份', 'info'); return false }
    triggerLocalBlobDownload(d, w, blob, `会议录音本地备份_${new Date().toISOString().slice(0, 10)}.wav`)
    onToast?.('已开始下载本地录音备份', 'ok'); return true
  }

  async function discardRecoverable() {
    const rec = state.recoverable
    if (!rec) return false
    state.recoverable = null; notify()
    await spool.clearSession(rec.sessionId)
    await api.deleteMeetingSession(rec.projectId, rec.sessionId, reqOpts).catch(() => {})
    onToast?.('已清理未完成的会议草稿', 'info'); return true
  }

  async function retryPausedSession() {
    const pid = state.session?.projectId || state.projectId
    const sid = state.session?.id
    if (!pid || !sid) return false
    try {
      const res = await api.retryMeetingSession(pid, sid, reqOpts)
      if (res?.session) applySessionDetail(res.session, res)
      notify(); onToast?.('已恢复实时整理', 'ok'); return true
    } catch (err) { onToast?.(mapMeetingErrorMessage(err), 'warn'); return false }
  }

  async function triggerHandoff() {
    const info = state.finalizedInfo
    const pid = info?.projectId || state.session?.projectId || state.projectId
    const sid = info?.sessionId || state.session?.id
    if (!pid || !sid || state.handoffBusy || info?.handedOff) return false
    state.handoffBusy = true; notify()
    try {
      const res = await api.handoffMeetingSession(pid, sid, {}, reqOpts)
      state.handoffBusy = false; state.phase = 'handed_off'
      if (state.finalizedInfo) state.finalizedInfo.handedOff = true
      notify(); onToast?.('已交由助手提炼需求变更，请在右侧对话查收', 'ok'); onHandoff?.(res); return true
    } catch (err) { state.handoffBusy = false; onToast?.(mapMeetingErrorMessage(err), 'warn'); notify(); return false }
  }

  function matchesActiveSessionEvent(payloadSessionId, payloadProjectId) {
    if (!state.session?.id || !payloadSessionId || payloadSessionId !== state.session.id) return false
    const expectedPid = state.session.projectId || state.projectId
    if (payloadProjectId && expectedPid && payloadProjectId !== expectedPid) return false
    return true
  }

  return {
    getSnapshot,
    subscribe: (fn) => { if (typeof fn === 'function') listeners.add(fn); return () => listeners.delete(fn) },
    setProject, refreshEstimate, scanForRecovery, openLauncher, closeIdlePanels, startLiveRecording, togglePause,
    addBookmark, removeBookmark, finalizeActiveSession, retryFinalize, importAudioFile, resumeRecoverable, finalizeRecoverable,
    exportRecoverableBackup, discardRecoverable, retryPausedSession, triggerHandoff,
    handleSseSessionUpdated: (payload) => {
      const s = payload?.session || payload
      const payloadPid = payload?.projectId || s?.projectId || ''
      if (!matchesActiveSessionEvent(s?.id, payloadPid)) return
      applySessionDetail({ ...s, projectId: s.projectId || payloadPid || state.session.projectId }, payload)
      if (s.status === 'completed' || s.status === 'handed_off') { completeFromSessionObj(s); return }
      if (s.status === 'failed' && state.phase === 'finalizing') { markFinalizeFailed({ message: s.errorMessage }); return }
      notify()
    },
    handleSseChunkTranscribed: (payload) => {
      if (!matchesActiveSessionEvent(payload?.sessionId, payload?.projectId)) return
      if (Array.isArray(payload.segments) && payload.segments.length > 0) { state.segments = mergeMeetingSegments(state.segments, payload.segments); notify() }
    },
    handleSseSessionFinalized: (payload) => {
      if (!matchesActiveSessionEvent(payload?.sessionId, payload?.projectId)) return
      completeFinalizedState({
        sessionId: payload.sessionId, projectId: payload.projectId || state.session.projectId || state.projectId,
        transcriptFileId: payload.transcriptFileId, transcriptPath: payload.transcriptPath,
        audioFileId: payload.audioFileId, durationSeconds: Number(payload.durationSeconds || state.elapsedSec),
        speakerCount: Number(payload.speakerCount || 1), bookmarkCount: Number(payload.bookmarkCount ?? state.bookmarks.length),
        handedOff: payload.status === 'handed_off',
      })
    },
    setCollapsed: (next) => { state.collapsed = Boolean(next); if (state.collapsed) state.sheetOpen = false; notify() },
    setSheetOpen: (next, tab = null) => { state.sheetOpen = Boolean(next); if (tab) state.sheetTab = tab; if (state.sheetOpen) state.collapsed = false; notify() },
    setSheetTab: (tab) => { if (['live', 'bookmarks', 'import'].includes(tab)) { state.sheetTab = tab; notify() } },
    destroy: () => {
      destroyed = true; stopRuntimeTimers(); stopFinalizePoller(); engine?.destroy?.(); engine = null; spool.destroy()
      if (beforeUnloadBound && w?.removeEventListener) { w.removeEventListener('beforeunload', handleBeforeUnload); beforeUnloadBound = false }
      listeners.clear()
    },
  }
}
