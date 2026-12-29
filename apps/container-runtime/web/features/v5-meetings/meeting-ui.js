// Subtraction-Refined `M3-B` (掌上精工录音器) UI (`web/features/v5-meetings/meeting-ui.js`).
// Dieter Rams × Misty Alabaster × Twilight Indigo · Solid Porcelain ONLY · Zero engineering jargon ·
// Safe DOM nodes only · Inline 2-click confirmations · In-place live meter/timer updates.

import { getPreviewProject, getPreviewProjectId, state as appState } from '../../modules/state.js'
import { clearEl, h, resolveDoc, resolveWin } from '../v5-extras/dom-utils.js'
import { formatMeetingDuration } from './meeting-helpers.js'
import { buildExpandableMeetingSheet, formatMeetingCostHint, MEETING_ICONS } from './meeting-ui-sheets.js'
import {
  formatHumSuspectedToast,
  getMeetingMicState,
  getPreferredMicDeviceId,
  listAudioInputDevices,
  requestMeetingMicSwitch,
  setPreferredMicDeviceId,
  subscribeMeetingMicState,
} from '../v5-stream/voice-mic-devices.js'

const METER_WEIGHTS = [0.58, 1.0, 0.84, 0.46]
const AUDIO_ACCEPT_ATTR = '.m4a,.mp3,.wav,.webm,.ogg,.aac,.flac,.mp4,audio/*'
const BLOCKING_OVERLAY_SELECTORS = [
  '.v5-art-share-scrim:not(.hidden)',
  '.v5-ar-scrim:not(.hidden)',
  '#v5-a3-popover:not(.hidden)',
  '#v5-acct-popover:not(.hidden)',
  '#v5-notify-popover:not(.hidden)',
  '#v5-confirm-popover:not(.hidden)',
  '.v5-cm3-scrim:not(.hidden)',
  '.v5x-comms-scrim:not(.hidden)',
  '.v5-wx-scrim:not(.hidden)',
  '.v5-u1-tooltip.is-open',
  '.v5-sel-annot-popover:not(.hidden)',
  '.v5-ctx-menu:not(.hidden)',
]

function isBlockingModalOpen(d) {
  if (!d?.querySelector) return false
  return BLOCKING_OVERLAY_SELECTORS.some((sel) => Boolean(d.querySelector(sel)))
}

function layoutTimelinePins(visiblePins, totalSec, trackW) {
  const gapPx = 8
  const padPx = 2
  const entries = visiblePins.map((bm, idx) => {
    const sec = Math.max(0, Number(bm.offsetMs || 0) / 1000)
    const tsStr = formatMeetingDuration(sec)
    const naturalRatio = Math.min(0.95, Math.max(0.05, sec / totalSec))
    return { bm, idx, sec, tsStr, naturalCx: naturalRatio * trackW, cx: naturalRatio * trackW, showTsText: false, wPx: 16 }
  })
  if (entries.length === 0) return entries

  // Right-to-left pass: keep timestamp on latest pin (and earlier pins only if naturally clear), else star-only + non-overlapping shift.
  let nextLeftPx = trackW - padPx + gapPx
  for (let i = entries.length - 1; i >= 0; i -= 1) {
    const e = entries[i]
    const tsW = e.tsStr.length > 5 ? 68 : 50
    const starW = 16
    const maxRight = nextLeftPx - gapPx
    if (i === entries.length - 1) {
      e.showTsText = true
      e.wPx = tsW
      e.cx = Math.min(Math.max(e.naturalCx, tsW / 2 + padPx), trackW - tsW / 2 - padPx)
    } else if (e.naturalCx + tsW / 2 <= maxRight && e.naturalCx - tsW / 2 >= padPx) {
      e.showTsText = true
      e.wPx = tsW
      e.cx = e.naturalCx
    } else {
      e.showTsText = false
      e.wPx = starW
      e.cx = Math.min(e.naturalCx, maxRight - starW / 2)
    }
    nextLeftPx = e.cx - e.wPx / 2
  }

  // Left-to-right clamp pass: guarantee inside [padPx, trackW - padPx] and zero pairwise overlap even when all pins start at 00:00.
  let minLeftPx = padPx
  for (let i = 0; i < entries.length; i += 1) {
    const e = entries[i]
    if (e.cx - e.wPx / 2 < minLeftPx) e.cx = minLeftPx + e.wPx / 2
    minLeftPx = e.cx + e.wPx / 2 + gapPx
  }
  const last = entries[entries.length - 1]
  if (last && last.cx + last.wPx / 2 > trackW - padPx) {
    let curMaxRight = trackW - padPx
    for (let i = entries.length - 1; i >= 0; i -= 1) {
      const e = entries[i]
      if (e.cx + e.wPx / 2 > curMaxRight) e.cx = curMaxRight - e.wPx / 2
      curMaxRight = e.cx - e.wPx / 2 - gapPx
    }
  }
  return entries.map((e) => ({ ...e, plotRatio: Math.min(0.98, Math.max(0.02, e.cx / trackW)) }))
}

function computeStructuralSig(snap, discardArmed, dragOver, viewCtx, micSig = '') {
  return JSON.stringify([
    snap.enabled, snap.phase, snap.collapsed, snap.sheetOpen, snap.sheetTab,
    snap.silenceWarning, snap.interruptedNotice || '', snap.session?.asrPausedReason || '',
    snap.syncState.online, snap.syncState.retryingCount > 0,
    snap.segments.length, snap.bookmarks.map((b) => b.id).join(','),
    snap.importState.active, snap.importState.progressPct, snap.importState.error || '',
    snap.recoverable?.sessionId || '', snap.recoverable?.durationSec || 0, snap.recoverable?.hasLocalBlobs || false,
    snap.finalizedInfo?.sessionId || '', snap.finalizedInfo?.handedOff || false,
    snap.handoffBusy, snap.errorMessage || '', snap.finalizeFailed, snap.estimate?.estimatedYuanPerMin || '',
    discardArmed, dragOver, viewCtx.inRepo, viewCtx.viewedPid, viewCtx.ownerPid, viewCtx.ownerTitle, viewCtx.trackBucket, micSig,
  ])
}

export function createMeetingUiController({ sessionCtrl, doc = null, win = null, onOpenTranscriptFile = null, onReturnToProject = null } = {}) {
  const getDoc = () => resolveDoc(doc)
  const getWin = () => resolveWin(win)

  let triggerBtnEl = null
  let dockHostEl = null
  let fileInputEl = null
  let discardConfirmArmed = false
  let bookmarkDraft = ''
  let dragOverActive = false
  let destroyed = false
  let globalKeysBound = false
  let resizeBound = false
  let lastStructuralSig = ''
  let lastSnap = sessionCtrl.getSnapshot()
  let micDevices = []
  let selectedMicId = getPreferredMicDeviceId(getWin())
  let liveMicState = getMeetingMicState()
  let micDeviceChangeBound = false

  const isRepoContextActive = () =>
    Boolean(appState.activeSpace === 'repo' && (getPreviewProject(appState)?.id || getPreviewProjectId(appState)))

  function isNarrowViewport() {
    const w = getWin()
    if (w?.matchMedia) {
      try { return Boolean(w.matchMedia('(max-width: 1023px)').matches) } catch { /* ignore */ }
    }
    return Number(w?.innerWidth || 1440) <= 1023
  }

  function resolveOwnerProjectTitle(snap, ownerPid) {
    if (snap.finalizedInfo?.projectTitle) return snap.finalizedInfo.projectTitle
    if (snap.sessionProjectTitle) return snap.sessionProjectTitle
    const preview = getPreviewProject(appState)
    if (preview && preview.id === ownerPid) return String(preview.title || preview.name || '').trim() || '当前项目'
    const found = Array.isArray(appState.projects) ? appState.projects.find((p) => p?.id === ownerPid) : null
    return String(found?.title || found?.name || '原项目').trim()
  }

  function resolveTrackWidthPx(d) {
    const vw = Number(getWin()?.innerWidth || 1440)
    const islandW = Number(d?.getElementById?.('v5-shell-center-island')?.clientWidth || 0)
    const deckW = vw <= 720
      ? Math.max(260, vw - 20)
      : Math.min(452, Math.max(260, (islandW > 0 ? islandW : vw) - 24))
    return Math.max(220, deckW - (vw <= 720 ? 54 : 62))
  }

  function getViewContext(snap, d) {
    const inRepo = isRepoContextActive()
    const viewedPid = inRepo ? String(getPreviewProject(appState)?.id || getPreviewProjectId(appState) || '') : ''
    const ownerPid = String(snap.finalizedInfo?.projectId || snap.session?.projectId || snap.projectId || '')
    const isLive = snap.phase === 'recording' || snap.phase === 'paused'
    const isViewingOwner = inRepo && Boolean(viewedPid) && (!ownerPid || viewedPid === ownerPid)
    const ownerTitle = resolveOwnerProjectTitle(snap, ownerPid)
    const trackW = resolveTrackWidthPx(d)
    return {
      inRepo, viewedPid, ownerPid, ownerTitle, isLive, isViewingOwner,
      isAwayWhileLive: isLive && Boolean(ownerPid) && !isViewingOwner,
      isAwayWhileFinalizingOrDone: ['finalizing', 'completed', 'handed_off'].includes(snap.phase) && Boolean(ownerPid) && !isViewingOwner,
      trackW, trackBucket: Math.round(trackW / 24),
    }
  }

  function ensureHiddenFileInput(d) {
    if (fileInputEl && fileInputEl.parentNode) return fileInputEl
    fileInputEl = h('input', {
      id: 'v5-meeting-audio-file-input', type: 'file', accept: AUDIO_ACCEPT_ATTR,
      class: 'v5-m3b-hidden-input', 'aria-hidden': 'true', tabindex: '-1',
      on: {
        change: (e) => {
          const f = e?.target?.files?.[0]
          if (f) void sessionCtrl.importAudioFile(f)
          if (e?.target) e.target.value = ''
        },
      },
    }, [], d)
    d.body?.appendChild?.(fileInputEl)
    return fileInputEl
  }

  function pickAudioFile() {
    const d = getDoc()
    if (d) ensureHiddenFileInput(d)?.click?.()
  }

  function buildMicMeter(d, level, paused) {
    const clamped = paused ? 0 : Math.max(0, Math.min(1, Number(level) || 0))
    const active = clamped > 0.04
    const bars = METER_WEIGHTS.map((w, idx) =>
      h('span', { class: 'v5-m3b-meter-bar', dataset: { meterBarIdx: String(idx) }, style: { height: `${active ? Math.round(3 + clamped * w * 11) : 3}px` } }, [], d),
    )
    return h('span', { class: `v5-m3b-meter${paused ? ' is-paused' : ''}`, dataset: { micMeter: 'true', micActive: active ? '1' : '0' }, 'aria-hidden': 'true' }, bars, d)
  }

  function buildStatusWhisper(d, snap) {
    const isOffline = !snap.syncState.online || snap.syncState.retryingCount > 0
    if (snap.phase === 'finalizing') {
      if (snap.finalizeFailed) {
        return h('span', { class: 'v5-m3b-sync is-offline' }, [h('span', { class: 'v5-m3b-sync-dot is-offline' }, [], d), h('span', { text: '整理未完成' }, [], d)], d)
      }
      return h('span', { class: 'v5-m3b-sync is-busy' }, [h('span', { class: 'v5-m3b-sync-dot is-indigo' }, [], d), h('span', { text: '正在整理纪要…' }, [], d)], d)
    }
    if (isOffline) {
      return h('span', { class: 'v5-m3b-sync is-offline' }, [h('span', { class: 'v5-m3b-sync-dot is-offline' }, [], d), h('span', { text: '网络中断 · 已本地暂存，联网后自动保存' }, [], d)], d)
    }
    return h('span', { class: 'v5-m3b-sync' }, [h('span', { class: 'v5-m3b-sync-dot' }, [], d), h('span', { text: snap.phase === 'paused' ? '已暂停 · 已实时保存' : '已实时保存' }, [], d)], d)
  }

  function updateLiveMetricsInPlace(snap) {
    const timeText = formatMeetingDuration(snap.elapsedSec)
    if (triggerBtnEl) {
      const trTime = triggerBtnEl.querySelector?.('.v5-m3b-entry-time')
      if (trTime) trTime.textContent = timeText
    }
    if (!dockHostEl) return
    dockHostEl.querySelectorAll?.('[data-live-timer="true"]')?.forEach?.((n) => { n.textContent = timeText })
    const totalSec = Math.max(snap.elapsedSec, 1)
    const r1 = dockHostEl.querySelector?.('[data-ruler="t1"]')
    const r2 = dockHostEl.querySelector?.('[data-ruler="t2"]')
    const rEnd = dockHostEl.querySelector?.('[data-ruler="end"]')
    if (r1) r1.textContent = formatMeetingDuration(Math.round(totalSec / 3))
    if (r2) r2.textContent = formatMeetingDuration(Math.round((totalSec * 2) / 3))
    if (rEnd) rEnd.textContent = timeText

    const paused = snap.phase !== 'recording'
    const clamped = paused ? 0 : Math.max(0, Math.min(1, Number(snap.micLevel) || 0))
    const active = clamped > 0.04
    dockHostEl.querySelectorAll?.('[data-mic-meter="true"]')?.forEach?.((meterEl) => {
      meterEl.dataset.micActive = active ? '1' : '0'
      meterEl.querySelectorAll?.('[data-meter-bar-idx]')?.forEach?.((bar) => {
        const idx = Number(bar.dataset.meterBarIdx || 0)
        bar.style.height = `${active ? Math.round(3 + clamped * (METER_WEIGHTS[idx] || 0.5) * 11) : 3}px`
      })
    })
    const bars = snap.amplitudeBars || []
    dockHostEl.querySelectorAll?.('[data-amp-idx]')?.forEach?.((bar) => {
      const idx = Number(bar.dataset.ampIdx || 0)
      if (bars[idx] !== undefined) {
        bar.style.height = `${paused ? Math.max(4, Math.round(bars[idx] * 0.45)) : Math.max(4, Math.round(bars[idx]))}px`
      }
    })
  }

  function renderTrigger() {
    const d = getDoc()
    if (!d) return null
    const narrow = isNarrowViewport()
    const snap = lastSnap
    const viewCtx = getViewContext(snap, d)
    const dockVisible = snap.enabled !== false && (
      (viewCtx.isViewingOwner && (snap.phase !== 'idle' || Boolean(snap.recoverable))) ||
      viewCtx.isAwayWhileLive ||
      viewCtx.isAwayWhileFinalizingOrDone
    )
    const centerIsland = d.getElementById?.('v5-shell-center-island') || null
    const streamHeadRight = d.getElementById?.('v5-stream-island-head')?.querySelector?.('.v5-stream-head-r') || null
    const subbarRight = d.getElementById?.('v5-shell-subbar-host')?.querySelector?.('.v5-canvas-ribbon-right') || null
    const mountHost = narrow ? (centerIsland || d.body || null) : (streamHeadRight || subbarRight)
    if (!mountHost || !viewCtx.inRepo || snap.enabled === false || (narrow && dockVisible)) {
      triggerBtnEl?.remove?.(); triggerBtnEl = null; return null
    }
    const isLiveHere = viewCtx.isLive && viewCtx.isViewingOwner
    const isOpenHere = viewCtx.isViewingOwner && (snap.phase === 'launcher' || isLiveHere || snap.phase === 'finalizing')
    if (triggerBtnEl && triggerBtnEl.parentNode !== mountHost) {
      triggerBtnEl.remove?.(); triggerBtnEl = null
    }
    const stale = d.getElementById?.('v5-btn-meeting-entry')
    if (stale && stale !== triggerBtnEl) stale.remove?.()

    if (!triggerBtnEl) {
      triggerBtnEl = h('button', {
        id: 'v5-btn-meeting-entry', type: 'button', class: 'v5-m3b-entry-pill', title: '会议录音与手机录音导入',
        on: {
          click: (e) => {
            e.stopPropagation?.()
            const cur = sessionCtrl.getSnapshot()
            const curCtx = getViewContext(cur, getDoc())
            if (curCtx.isAwayWhileLive) { sessionCtrl.openLauncher('live'); return }
            if (cur.phase === 'recording' || cur.phase === 'paused') sessionCtrl.setCollapsed(!cur.collapsed)
            else if (cur.phase === 'launcher') sessionCtrl.closeIdlePanels()
            else sessionCtrl.openLauncher('live')
          },
        },
      }, [], d)
      if (narrow) {
        mountHost.appendChild(triggerBtnEl)
      } else {
        const mountingInSubbar = mountHost === subbarRight
        const anchor = mountingInSubbar
          ? subbarRight?.querySelector?.('#v5-btn-artifacts-entry') || subbarRight?.querySelector?.('#v5-subbar-ver-chip') || subbarRight?.firstChild || null
          : mountHost.firstChild || null
        mountHost.insertBefore(triggerBtnEl, anchor?.parentNode === mountHost ? anchor : null)
      }
    }
    triggerBtnEl.classList.toggle('is-mobile-fab', narrow)
    triggerBtnEl.classList.toggle('is-open', isOpenHere)
    triggerBtnEl.classList.toggle('is-live', isLiveHere)
    triggerBtnEl.setAttribute('aria-expanded', String(isOpenHere && !snap.collapsed))
    clearEl(triggerBtnEl)
    if (isLiveHere) {
      triggerBtnEl.appendChild(h('span', { class: `v5-m3b-rec-dot is-sm${snap.phase === 'paused' ? ' is-paused' : ''}` }, [], d))
      triggerBtnEl.appendChild(h('span', { class: 'v5-m3b-entry-time', text: formatMeetingDuration(snap.elapsedSec) }, [], d))
    } else {
      triggerBtnEl.appendChild(MEETING_ICONS.mic(d, 12))
      triggerBtnEl.appendChild(h('span', { class: 'v5-m3b-entry-label', text: '会议录音' }, [], d))
    }
    return triggerBtnEl
  }

  function buildAcousticTimeline(d, snap, trackW) {
    const totalSec = Math.max(snap.elapsedSec, 1)
    const bars = snap.amplitudeBars || []
    const isPaused = snap.phase === 'paused'
    const pinsLayer = h('div', { class: 'v5-m3b-pins-layer' }, [], d)
    const barsTrack = h('div', { class: 'v5-m3b-bars-track' }, [], d)
    const markedIdxSet = new Set()
    const pinEntries = layoutTimelinePins((snap.bookmarks || []).slice(-4), totalSec, trackW)
    for (const { bm, idx, tsStr, plotRatio, showTsText } of pinEntries) {
      const pct = `${(plotRatio * 100).toFixed(2)}%`
      markedIdxSet.add(Math.min(Math.max(0, bars.length - 1), Math.floor(plotRatio * bars.length)))
      pinsLayer.appendChild(h('button', {
        type: 'button', class: `v5-m3b-pin${idx === pinEntries.length - 1 ? ' is-latest' : ''}`,
        style: { left: pct }, title: `${tsStr} · ${bm.note || '重点时刻'}`, dataset: { bookmarkId: bm.id },
        on: { click: () => sessionCtrl.setSheetOpen(true, 'bookmarks') },
      }, [h('span', { class: 'v5-m3b-pin-star', text: '★' }, [], d), showTsText ? h('span', { text: tsStr }, [], d) : null], d))
      barsTrack.appendChild(h('span', { class: 'v5-m3b-pin-stem', style: { left: pct } }, [], d))
    }
    bars.forEach((rawH, i) => {
      const cls = markedIdxSet.has(i) ? 'v5-m3b-bar is-marked' : i >= bars.length - 6 ? 'v5-m3b-bar is-live' : i >= bars.length - 18 ? 'v5-m3b-bar is-recent' : 'v5-m3b-bar'
      const hPx = isPaused ? Math.max(4, Math.round(rawH * 0.45)) : Math.max(4, Math.round(rawH))
      barsTrack.appendChild(h('span', { class: cls, dataset: { ampIdx: String(i) }, style: { height: `${hPx}px` } }, [], d))
    })
    barsTrack.appendChild(h('span', { class: 'v5-m3b-playhead' }, [], d))
    return h('div', { class: 'v5-m3b-timeline-box' }, [
      pinsLayer, barsTrack,
      h('div', { class: 'v5-m3b-ruler' }, [
        h('span', { text: '00:00' }, [], d),
        h('span', { dataset: { ruler: 't1' }, text: formatMeetingDuration(Math.round(totalSec / 3)) }, [], d),
        h('span', { dataset: { ruler: 't2' }, text: formatMeetingDuration(Math.round((totalSec * 2) / 3)) }, [], d),
        h('span', { dataset: { ruler: 'end' }, text: formatMeetingDuration(snap.elapsedSec) }, [], d),
      ], d),
    ], d)
  }

  function buildRecoveryStrip(d, rec) {
    const durText = rec.durationSec > 0 ? formatMeetingDuration(rec.durationSec) : '刚录制'
    const discardBtns = discardConfirmArmed
      ? [
          h('button', { type: 'button', class: 'v5-m3b-recov-btn is-danger', dataset: { action: 'confirm-discard-recovery' }, text: '确认放弃', on: { click: () => { discardConfirmArmed = false; void sessionCtrl.discardRecoverable() } } }, [], d),
          h('button', { type: 'button', class: 'v5-m3b-recov-btn', text: '取消', on: { click: () => { discardConfirmArmed = false; renderDock({ force: true }) } } }, [], d),
        ]
      : [h('button', { type: 'button', class: 'v5-m3b-recov-btn is-muted', dataset: { action: 'arm-discard-recovery' }, text: '放弃', on: { click: () => { discardConfirmArmed = true; renderDock({ force: true }) } } }, [], d)]
    return h('div', { class: 'v5-m3b-recovery', role: 'region', 'aria-label': '未完成会议录音恢复' }, [
      h('div', { class: 'v5-m3b-recov-head' }, [
        h('span', { class: 'v5-m3b-recov-title', text: '发现上次未完成的会议录音' }, [], d),
        h('span', { class: 'v5-m3b-recov-meta', text: `${rec.title || '会议录音'} · ${durText}` }, [], d),
      ], d),
      h('div', { class: 'v5-m3b-recov-acts' }, [
        h('button', { type: 'button', class: 'v5-m3b-recov-btn', dataset: { action: 'resume-recovery' }, text: '继续录音', on: { click: () => void sessionCtrl.resumeRecoverable() } }, [], d),
        h('button', { type: 'button', class: 'v5-m3b-recov-btn is-primary', dataset: { action: 'finalize-recovery' }, text: '直接整理纪要', on: { click: () => void sessionCtrl.finalizeRecoverable() } }, [], d),
        rec.hasLocalBlobs ? h('button', { type: 'button', class: 'v5-m3b-recov-btn', dataset: { action: 'export-recovery' }, text: '导出本地备份', on: { click: () => void sessionCtrl.exportRecoverableBackup() } }, [], d) : null,
        ...discardBtns,
      ], d),
    ], d)
  }

  function buildCompletedCard(d, snap, viewCtx) {
    const info = snap.finalizedInfo
    if (!info) return null
    const subParts = [formatMeetingDuration(info.durationSeconds), `${info.speakerCount} 位发言人`]
    if (info.bookmarkCount > 0) subParts.push(`${info.bookmarkCount} 处重点`)
    const prefix = viewCtx && !viewCtx.isViewingOwner && viewCtx.ownerTitle ? `「${viewCtx.ownerTitle}」` : ''
    return h('div', { class: 'v5-m3b-complete', role: 'status', 'aria-live': 'polite' }, [
      h('div', { class: 'v5-m3b-comp-top' }, [
        h('div', { class: 'v5-m3b-comp-copy' }, [
          h('span', { class: 'v5-m3b-comp-title' }, [h('span', { class: 'v5-m3b-sync-dot' }, [], d), h('span', { text: `${prefix}会议纪要已归档至 01-原始资料/会议记录/` }, [], d)], d),
          h('span', { class: 'v5-m3b-comp-sub', text: subParts.join(' · ') }, [], d),
        ], d),
        h('button', { type: 'button', class: 'v5-m3b-ico-btn', 'aria-label': '关闭提示', on: { click: () => sessionCtrl.closeIdlePanels() } }, [MEETING_ICONS.close(d, 13)], d),
      ], d),
      h('div', { class: 'v5-m3b-comp-acts' }, [
        info.transcriptFileId ? h('button', { type: 'button', class: 'v5-m3b-ghost-btn', text: '查看纪要', on: { click: () => onOpenTranscriptFile?.(info) } }, [], d) : null,
        !viewCtx || viewCtx.isViewingOwner ? h('button', { type: 'button', class: 'v5-m3b-ghost-btn', text: '再录一场', on: { click: () => void sessionCtrl.startLiveRecording() } }, [], d) : null,
        info.handedOff
          ? h('span', { class: 'v5-m3b-handed-ok', text: '已交给助手，请在右侧查收' }, [], d)
          : h('button', { type: 'button', class: 'v5-m3b-end-pill', disabled: snap.handoffBusy, dataset: { action: 'handoff-meeting' }, text: snap.handoffBusy ? '正在交接…' : '交给助手提炼需求变更', on: { click: () => void sessionCtrl.triggerHandoff() } }, [], d),
      ], d),
    ], d)
  }

  async function refreshMicDevices() {
    const md = getWin()?.navigator?.mediaDevices || globalThis.navigator?.mediaDevices || null
    const next = await listAudioInputDevices(md)
    if (destroyed) return next
    const prevKey = micDevices.map((x) => `${x.deviceId}:${x.label}`).join('|')
    const nextKey = next.map((x) => `${x.deviceId}:${x.label}`).join('|')
    micDevices = next
    if (prevKey !== nextKey) renderDock()
    return next
  }

  function handleMicDeviceSelect(nextId) {
    selectedMicId = setPreferredMicDeviceId(nextId, getWin())
    if (lastSnap.phase === 'recording') void requestMeetingMicSwitch(selectedMicId).catch(() => {})
    renderDock({ force: true })
  }

  function buildMicSelectorRow(d, snap, { compact = false } = {}) {
    const activeLabel = String(liveMicState.deviceLabel || '').trim()
    if (micDevices.length === 0 && !activeLabel) return null
    const opts = micDevices.length > 0
      ? micDevices
      : [{ deviceId: liveMicState.deviceId || '', label: activeLabel || '系统默认麦克风', isDefault: true }]
    const currentId = selectedMicId || liveMicState.deviceId || opts[0]?.deviceId || ''
    const selectEl = h('select', {
      class: 'v5-m3b-mic-select',
      'aria-label': '选择会议录音麦克风',
      dataset: { action: 'select-meeting-mic' },
      value: currentId,
      style: {
        maxWidth: compact ? '180px' : '240px', fontSize: '11px', color: '#2E2B42',
        background: '#FFFFFF', border: '1px solid #DCDFE8', borderRadius: '6px',
        padding: '2px 6px', height: '24px', cursor: 'pointer',
      },
      on: { change: (e) => handleMicDeviceSelect(e?.target?.value ?? '') },
    }, opts.map((dev) => h('option', {
      value: dev.deviceId,
      text: dev.label,
      ...(dev.deviceId === currentId ? { selected: true } : {}),
    }, [], d)), d)
    return h('div', {
      class: `v5-m3b-mic-row${compact ? ' is-compact' : ''}`,
      dataset: { activeMicLabel: activeLabel || opts[0]?.label || '' },
      style: {
        display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '8px',
        padding: compact ? '4px 14px 2px' : '0 16px 8px', fontSize: '11px', color: '#595670',
      },
    }, [
      h('span', { class: 'v5-m3b-mic-lbl', text: activeLabel ? `麦克风 · ${activeLabel}` : '麦克风' }, [], d),
      selectEl,
    ], d)
  }

  function buildLauncherDeck(d, snap) {
    return h('div', { class: 'v5-m3b-deck is-idle', role: 'dialog', 'aria-label': '会议录音启动器' }, [
      h('div', { class: 'v5-m3b-idle-top' }, [
        h('div', { class: 'v5-m3b-idle-copy' }, [
          h('span', { class: 'v5-m3b-idle-title', text: '会议录音' }, [], d),
          h('span', { class: 'v5-m3b-idle-sub', text: '现场长时录音或导入手机录音，自动整理纪要' }, [], d),
        ], d),
        h('button', { type: 'button', class: 'v5-m3b-ico-btn', 'aria-label': '关闭会议录音面板', on: { click: () => sessionCtrl.closeIdlePanels() } }, [MEETING_ICONS.close(d, 13)], d),
      ], d),
      h('div', { class: 'v5-m3b-idle-actions' }, [
        h('button', { type: 'button', class: 'v5-m3b-start-pill', dataset: { action: 'start-live-recording' }, on: { click: () => void sessionCtrl.startLiveRecording() } }, [h('span', { class: 'v5-m3b-rec-core' }, [], d), h('span', { text: '现场录音' }, [], d)], d),
        h('button', { type: 'button', class: 'v5-m3b-secondary-pill', dataset: { action: 'open-import-tab' }, on: { click: () => sessionCtrl.setSheetOpen(true, 'import') } }, [MEETING_ICONS.upload(d, 13), h('span', { text: '导入手机录音' }, [], d)], d),
      ], d),
      buildMicSelectorRow(d, snap),
      snap.errorMessage ? h('p', { class: 'v5-m3b-inline-err', role: 'alert', text: snap.errorMessage }, [], d) : null,
      h('div', { class: 'v5-m3b-idle-foot' }, [
        h('span', { class: 'v5-m3b-cost-txt', text: formatMeetingCostHint(snap.estimate) }, [], d),
        h('span', { class: 'v5-m3b-consent-txt', text: '请确保参会各方知悉并同意本次录音与整理' }, [], d),
      ], d),
    ], d)
  }

  function buildScopedLiveIndicator(d, snap, viewCtx) {
    const isPaused = snap.phase === 'paused'
    const label = isPaused ? `「${viewCtx.ownerTitle}」录音已暂停` : `正在为「${viewCtx.ownerTitle}」录音`
    return h('div', {
      class: 'v5-m3b-scoped-pill', role: 'region', 'aria-label': label,
      dataset: { scopedOwnerProjectId: viewCtx.ownerPid },
    }, [
      h('div', { class: 'v5-m3b-scoped-info' }, [
        h('span', { class: `v5-m3b-rec-dot${isPaused ? ' is-paused' : ''}` }, [], d),
        h('span', { class: 'v5-m3b-jewel-time', dataset: { liveTimer: 'true' }, text: formatMeetingDuration(snap.elapsedSec) }, [], d),
        buildMicMeter(d, snap.micLevel, isPaused),
        h('span', { class: 'v5-m3b-scoped-label', text: label, title: label }, [], d),
      ], d),
      h('div', { class: 'v5-m3b-scoped-acts' }, [
        h('button', { type: 'button', class: 'v5-m3b-recov-btn', dataset: { action: 'scoped-toggle-pause' }, text: isPaused ? '继续' : '暂停', on: { click: () => void sessionCtrl.togglePause() } }, [], d),
        h('button', { type: 'button', class: 'v5-m3b-recov-btn is-primary', dataset: { action: 'scoped-finalize' }, text: '结束并整理', on: { click: () => void sessionCtrl.finalizeActiveSession() } }, [], d),
        onReturnToProject
          ? h('button', { type: 'button', class: 'v5-m3b-recov-btn', dataset: { action: 'scoped-return-project' }, text: '返回项目', on: { click: () => onReturnToProject(viewCtx.ownerPid) } }, [], d)
          : null,
      ], d),
    ], d)
  }

  function buildActiveDeck(d, snap, trackW) {
    const isPaused = snap.phase === 'paused'
    const isFinalizing = snap.phase === 'finalizing'
    const isFinalizeFailed = isFinalizing && Boolean(snap.finalizeFailed)
    if (snap.collapsed && !isFinalizing) {
      return h('button', {
        type: 'button', class: 'v5-m3b-jewel-pill', dataset: { action: 'expand-m3b' },
        title: '展开会议录音器', 'aria-label': '展开会议录音器', on: { click: () => sessionCtrl.setCollapsed(false) },
      }, [
        h('span', { class: `v5-m3b-rec-dot${isPaused ? ' is-paused' : ''}` }, [], d),
        h('span', { class: 'v5-m3b-jewel-time', dataset: { liveTimer: 'true' }, text: formatMeetingDuration(snap.elapsedSec) }, [], d),
        buildMicMeter(d, snap.micLevel, isPaused),
        MEETING_ICONS.chevronU(d, 12),
      ], d)
    }

    const alerts = []
    if (liveMicState.humSuspected && snap.phase === 'recording') {
      alerts.push(h('div', { class: 'v5-m3b-alert is-silence', role: 'alert', dataset: { humAlert: '1' } }, [
        h('span', { text: formatHumSuspectedToast(liveMicState.deviceLabel) }, [], d),
      ], d))
    } else if (snap.silenceWarning && snap.phase === 'recording') {
      const micSuffix = liveMicState.deviceLabel ? `（当前：${liveMicState.deviceLabel}）` : ''
      alerts.push(h('div', { class: 'v5-m3b-alert is-silence', role: 'alert' }, [
        h('span', { text: `已连续 10 秒未检测到声音，请检查麦克风${micSuffix}` }, [], d),
      ], d))
    }
    if (snap.interruptedNotice) alerts.push(h('div', { class: 'v5-m3b-alert is-info', role: 'status' }, [h('span', { text: snap.interruptedNotice }, [], d)], d))
    if (snap.session?.asrPausedReason) {
      alerts.push(h('div', { class: 'v5-m3b-alert is-info', role: 'status' }, [
        h('span', { text: '录音仍在安全保存中 · 实时整理已暂停' }, [], d),
        h('button', { type: 'button', class: 'v5-m3b-alert-act', text: '继续整理', on: { click: () => void sessionCtrl.retryPausedSession() } }, [], d),
      ], d))
    }
    if (snap.errorMessage && (isFinalizeFailed || snap.phase === 'recording' || snap.phase === 'paused')) {
      alerts.push(h('div', { class: 'v5-m3b-alert is-silence', role: 'alert', dataset: { finalizeError: isFinalizeFailed ? '1' : '0' } }, [
        h('span', { text: snap.errorMessage }, [], d),
      ], d))
    }

    const transportRow = isFinalizeFailed
      ? h('div', { class: 'v5-m3b-transport is-error-actions' }, [
          h('button', { type: 'button', class: 'v5-m3b-ghost-btn', dataset: { action: 'close-failed-finalize' }, text: '关闭', on: { click: () => sessionCtrl.closeIdlePanels() } }, [], d),
          h('button', { type: 'button', class: 'v5-m3b-end-pill', dataset: { action: 'retry-finalize' }, text: '重试整理', on: { click: () => void sessionCtrl.retryFinalize() } }, [], d),
        ], d)
      : h('div', { class: 'v5-m3b-transport' }, [
          h('div', { class: 'v5-m3b-tr-l' }, [
            h('button', { type: 'button', class: 'v5-m3b-ghost-btn', disabled: isFinalizing, on: { click: () => sessionCtrl.setSheetOpen(true, 'import') } }, [MEETING_ICONS.upload(d, 12), h('span', { class: 'v5-m3b-hide-mob', text: '导入音频' }, [], d)], d),
          ], d),
          h('div', { class: 'v5-m3b-tr-center' }, [
            h('button', { type: 'button', class: 'v5-m3b-dial-btn', disabled: isFinalizing, title: isPaused ? '继续录音' : '暂停录音', 'aria-label': isPaused ? '继续录音' : '暂停录音', dataset: { action: 'toggle-pause' }, on: { click: () => void sessionCtrl.togglePause() } }, [isPaused ? MEETING_ICONS.play(d, 12) : MEETING_ICONS.pause(d, 12)], d),
            h('button', { type: 'button', class: 'v5-m3b-dial-btn is-star', disabled: isFinalizing, title: '标记重点时刻', 'aria-label': '标记重点', dataset: { action: 'add-bookmark' }, on: { click: () => void sessionCtrl.addBookmark('重点时刻', 'highlight') } }, [MEETING_ICONS.star(d, 14)], d),
            h('button', { type: 'button', class: 'v5-m3b-end-pill', disabled: isFinalizing, dataset: { action: 'finalize-meeting' }, on: { click: () => void sessionCtrl.finalizeActiveSession() } }, [MEETING_ICONS.stop(d, 10), h('span', { text: isFinalizing ? '整理中…' : '结束并整理' }, [], d)], d),
          ], d),
          h('div', { class: 'v5-m3b-tr-r' }, [
            h('button', { type: 'button', class: 'v5-m3b-bm-count-btn', title: '查看重点标记', text: `★ ${snap.bookmarks.length}`, on: { click: () => sessionCtrl.setSheetOpen(true, 'bookmarks') } }, [], d),
          ], d),
        ], d)

    return h('div', { class: 'v5-m3b-deck', role: 'region', 'aria-label': '掌上精工录音器' }, [
      h('div', { class: 'v5-m3b-top' }, [
        h('div', { class: 'v5-m3b-readout' }, [
          h('div', { class: 'v5-m3b-timer-wrap' }, [
            h('span', { class: `v5-m3b-rec-dot${isPaused || isFinalizing ? ' is-paused' : ''}` }, [], d),
            h('span', { class: 'v5-m3b-timer', dataset: { liveTimer: 'true' }, text: formatMeetingDuration(snap.elapsedSec) }, [], d),
            buildMicMeter(d, snap.micLevel, isPaused || isFinalizing),
          ], d),
          buildStatusWhisper(d, snap),
        ], d),
        h('div', { class: 'v5-m3b-top-acts' }, [
          h('button', { type: 'button', class: `v5-m3b-ico-btn${snap.sheetOpen ? ' is-active' : ''}`, title: snap.sheetOpen ? '收起实时转写' : '展开实时转写与导入', 'aria-label': '展开或收起实时转写', dataset: { action: 'toggle-m3b-sheet' }, on: { click: () => sessionCtrl.setSheetOpen(!snap.sheetOpen) } }, [MEETING_ICONS.transcript(d, 14)], d),
          isFinalizeFailed
            ? h('button', { type: 'button', class: 'v5-m3b-ico-btn', title: '关闭', 'aria-label': '关闭', dataset: { action: 'close-failed-finalize-top' }, on: { click: () => sessionCtrl.closeIdlePanels() } }, [MEETING_ICONS.close(d, 13)], d)
            : !isFinalizing
              ? h('button', { type: 'button', class: 'v5-m3b-ico-btn', title: '收起为迷你胶囊', 'aria-label': '收起为迷你胶囊', dataset: { action: 'collapse-m3b' }, on: { click: () => sessionCtrl.setCollapsed(true) } }, [MEETING_ICONS.collapse(d, 12)], d)
              : null,
        ], d),
      ], d),
      ...alerts,
      !isFinalizing ? buildMicSelectorRow(d, snap, { compact: true }) : null,
      buildAcousticTimeline(d, snap, trackW),
      transportRow,
    ], d)
  }

  function renderDock({ force = false } = {}) {
    const d = getDoc()
    if (!d) return null
    const centerIsland = d.getElementById?.('v5-shell-center-island') || null
    const snap = lastSnap
    const viewCtx = getViewContext(snap, d)
    const showHere = viewCtx.isViewingOwner && (snap.phase !== 'idle' || Boolean(snap.recoverable))
    const showScoped = viewCtx.isAwayWhileLive || viewCtx.isAwayWhileFinalizingOrDone
    const showDock = snap.enabled !== false && (showHere || showScoped)
    if (!centerIsland || !showDock) {
      lastStructuralSig = ''
      if (dockHostEl) { dockHostEl.classList.add('hidden'); clearEl(dockHostEl) }
      return null
    }
    const micSig = `${liveMicState.humSuspected}:${liveMicState.deviceLabel}:${selectedMicId}:${micDevices.map((x) => `${x.deviceId}=${x.label}`).join(',')}`
    const nextSig = computeStructuralSig(snap, discardConfirmArmed, dragOverActive, viewCtx, micSig)
    if (!force && dockHostEl && dockHostEl.parentNode === centerIsland && nextSig === lastStructuralSig) {
      updateLiveMetricsInPlace(snap)
      return dockHostEl
    }
    lastStructuralSig = nextSig
    if (!dockHostEl || dockHostEl.parentNode !== centerIsland) {
      dockHostEl = centerIsland.querySelector?.('#v5-meeting-dock-host') || h('div', { id: 'v5-meeting-dock-host', class: 'v5-m3b-anchor' }, [], d)
      if (dockHostEl.parentNode !== centerIsland) centerIsland.appendChild(dockHostEl)
    }
    dockHostEl.classList.remove('hidden')
    clearEl(dockHostEl)

    if (viewCtx.isAwayWhileLive) {
      dockHostEl.appendChild(buildScopedLiveIndicator(d, snap, viewCtx))
      return dockHostEl
    }
    if (viewCtx.isAwayWhileFinalizingOrDone && snap.phase === 'finalizing') {
      const failed = Boolean(snap.finalizeFailed)
      const label = failed
        ? `「${viewCtx.ownerTitle}」整理未完成：${snap.errorMessage || '请重试'}`
        : `「${viewCtx.ownerTitle}」正在整理纪要…`
      dockHostEl.appendChild(h('div', { class: 'v5-m3b-scoped-pill', role: failed ? 'alert' : 'status', dataset: { scopedOwnerProjectId: viewCtx.ownerPid } }, [
        h('div', { class: 'v5-m3b-scoped-info' }, [
          h('span', { class: `v5-m3b-sync-dot ${failed ? 'is-offline' : 'is-indigo'}` }, [], d),
          h('span', { class: 'v5-m3b-scoped-label', text: label, title: label }, [], d),
        ], d),
        h('div', { class: 'v5-m3b-scoped-acts' }, [
          failed ? h('button', { type: 'button', class: 'v5-m3b-recov-btn is-primary', dataset: { action: 'retry-finalize' }, text: '重试整理', on: { click: () => void sessionCtrl.retryFinalize() } }, [], d) : null,
          failed ? h('button', { type: 'button', class: 'v5-m3b-recov-btn', dataset: { action: 'close-failed-finalize' }, text: '关闭', on: { click: () => sessionCtrl.closeIdlePanels() } }, [], d) : null,
          !failed && onReturnToProject ? h('button', { type: 'button', class: 'v5-m3b-recov-btn', dataset: { action: 'scoped-return-project' }, text: '返回项目', on: { click: () => onReturnToProject(viewCtx.ownerPid) } }, [], d) : null,
        ], d),
      ], d))
      return dockHostEl
    }
    if (snap.phase === 'idle' && snap.recoverable) { dockHostEl.appendChild(buildRecoveryStrip(d, snap.recoverable)); return dockHostEl }
    if (snap.phase === 'completed' || snap.phase === 'handed_off') {
      const card = buildCompletedCard(d, snap, viewCtx)
      if (card) dockHostEl.appendChild(card)
      return dockHostEl
    }
    if (snap.sheetOpen && !snap.collapsed) {
      dockHostEl.appendChild(buildExpandableMeetingSheet(d, snap, {
        sessionCtrl, pickAudioFile,
        getBookmarkDraft: () => bookmarkDraft,
        setBookmarkDraft: (v) => { bookmarkDraft = v },
        getDragOver: () => dragOverActive,
        setDragOver: (v) => { if (dragOverActive !== v) { dragOverActive = v; renderDock({ force: true }) } },
      }))
    }
    if ((snap.phase === 'launcher' || snap.phase === 'importing') && !snap.sheetOpen) {
      dockHostEl.appendChild(buildLauncherDeck(d, snap))
    } else if (['recording', 'paused', 'finalizing'].includes(snap.phase)) {
      dockHostEl.appendChild(buildActiveDeck(d, snap, viewCtx.trackW))
    }
    return dockHostEl
  }

  function onKeyDownCapture(e) {
    if (!e || e.key !== 'Escape' || isBlockingModalOpen(getDoc())) return
    const snap = lastSnap
    if (
      snap.sheetOpen ||
      ['launcher', 'completed', 'handed_off'].includes(snap.phase) ||
      (snap.phase === 'finalizing' && snap.finalizeFailed)
    ) {
      if (sessionCtrl.closeIdlePanels()) { e.preventDefault?.(); e.stopImmediatePropagation?.() }
    }
  }

  function onViewportResize() {
    if (destroyed) return
    renderTrigger()
    renderDock()
  }

  function bindKeys() {
    const d = getDoc()
    const w = getWin()
    if (!globalKeysBound && d?.addEventListener) { d.addEventListener('keydown', onKeyDownCapture, { capture: true }); globalKeysBound = true }
    if (!resizeBound && w?.addEventListener) { w.addEventListener('resize', onViewportResize); resizeBound = true }
    const md = w?.navigator?.mediaDevices || globalThis.navigator?.mediaDevices
    if (!micDeviceChangeBound && md?.addEventListener) { md.addEventListener('devicechange', onMediaDeviceChange); micDeviceChangeBound = true }
  }

  const onMediaDeviceChange = () => { if (!destroyed) void refreshMicDevices() }
  const unsubMic = subscribeMeetingMicState((next) => {
    liveMicState = next
    if (!destroyed) renderDock()
  })
  const unsub = sessionCtrl.subscribe((snap) => {
    const prevPhase = lastSnap.phase
    lastSnap = snap
    if (!snap.recoverable) discardConfirmArmed = false
    if (!destroyed) {
      if ((snap.phase === 'launcher' || snap.phase === 'recording') && prevPhase !== snap.phase) void refreshMicDevices()
      renderTrigger(); renderDock()
    }
  })

  bindKeys()
  return {
    sync: () => { if (!destroyed) { bindKeys(); lastSnap = sessionCtrl.getSnapshot(); renderTrigger(); renderDock({ force: true }) } },
    destroy: () => {
      if (destroyed) return
      destroyed = true; unsub(); unsubMic()
      if (micDeviceChangeBound) { (getWin()?.navigator?.mediaDevices || globalThis.navigator?.mediaDevices)?.removeEventListener?.('devicechange', onMediaDeviceChange); micDeviceChangeBound = false }
      if (globalKeysBound) { getDoc()?.removeEventListener?.('keydown', onKeyDownCapture, { capture: true }); globalKeysBound = false }
      if (resizeBound) { getWin()?.removeEventListener?.('resize', onViewportResize); resizeBound = false }
      triggerBtnEl?.remove?.(); dockHostEl?.remove?.(); fileInputEl?.remove?.()
      triggerBtnEl = null; dockHostEl = null; fileInputEl = null
    },
    pickAudioFile,
    getTriggerEl: () => triggerBtnEl,
    getDockEl: () => dockHostEl,
  }
}
