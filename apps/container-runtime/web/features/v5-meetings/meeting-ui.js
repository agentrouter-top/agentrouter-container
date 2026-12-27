// Subtraction-Refined `M3-B` (掌上精工录音器) UI (`web/features/v5-meetings/meeting-ui.js`).
// Dieter Rams × Misty Alabaster × Twilight Indigo · Solid Porcelain ONLY · Zero engineering jargon ·
// Safe DOM nodes only · Inline 2-click confirmations · In-place live meter/timer updates.

import { getPreviewProject, getPreviewProjectId, state as appState } from '../../modules/state.js'
import { clearEl, h, resolveDoc, resolveWin } from '../v5-extras/dom-utils.js'
import { formatMeetingDuration } from './meeting-helpers.js'
import { buildExpandableMeetingSheet, formatMeetingCostHint, MEETING_ICONS } from './meeting-ui-sheets.js'

const METER_WEIGHTS = [0.58, 1.0, 0.84, 0.46]
const AUDIO_ACCEPT_ATTR = '.m4a,.mp3,.wav,.webm,.ogg,.aac,.flac,.mp4,audio/*'

function isBlockingModalOpen(d) {
  if (!d) return false
  return Boolean(
    d.querySelector?.('.v5-art-share-scrim:not(.hidden)') ||
    d.querySelector?.('.v5-ar-scrim:not(.hidden)') ||
    d.querySelector?.('#v5-a3-popover:not(.hidden)'),
  )
}

function computeStructuralSig(snap, discardArmed, dragOver) {
  return JSON.stringify([
    snap.enabled, snap.phase, snap.collapsed, snap.sheetOpen, snap.sheetTab,
    snap.silenceWarning, snap.interruptedNotice || '', snap.session?.asrPausedReason || '',
    snap.syncState.online, snap.syncState.retryingCount > 0,
    snap.segments.length, snap.bookmarks.map((b) => b.id).join(','),
    snap.importState.active, snap.importState.progressPct, snap.importState.error || '',
    snap.recoverable?.sessionId || '', snap.recoverable?.durationSec || 0, snap.recoverable?.hasLocalBlobs || false,
    snap.finalizedInfo?.sessionId || '', snap.finalizedInfo?.handedOff || false,
    snap.handoffBusy, snap.errorMessage || '', snap.estimate?.estimatedYuanPerMin || '',
    discardArmed, dragOver,
  ])
}

export function createMeetingUiController({ sessionCtrl, doc = null, win = null, onOpenTranscriptFile = null } = {}) {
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
  let lastStructuralSig = ''
  let lastSnap = sessionCtrl.getSnapshot()

  const isRepoContextActive = () =>
    Boolean(appState.activeSpace === 'repo' && (getPreviewProject(appState)?.id || getPreviewProjectId(appState)))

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
    const streamHeadRight = d.getElementById?.('v5-stream-island-head')?.querySelector?.('.v5-stream-head-r') || null
    const subbarRight = d.getElementById?.('v5-shell-subbar-host')?.querySelector?.('.v5-canvas-ribbon-right') || null
    const mountHost = streamHeadRight || subbarRight
    const snap = lastSnap
    if (!mountHost || !isRepoContextActive() || snap.enabled === false) {
      triggerBtnEl?.remove?.(); triggerBtnEl = null; return null
    }
    const isLive = snap.phase === 'recording' || snap.phase === 'paused'
    const isOpen = snap.phase === 'launcher' || isLive || snap.phase === 'finalizing'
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
            if (cur.phase === 'recording' || cur.phase === 'paused') sessionCtrl.setCollapsed(!cur.collapsed)
            else if (cur.phase === 'launcher') sessionCtrl.closeIdlePanels()
            else sessionCtrl.openLauncher('live')
          },
        },
      }, [], d)
      const anchor = streamHeadRight
        ? streamHeadRight.firstChild || null
        : subbarRight?.querySelector?.('#v5-btn-artifacts-entry') || subbarRight?.querySelector?.('#v5-subbar-ver-chip') || subbarRight?.firstChild || null
      mountHost.insertBefore(triggerBtnEl, anchor?.parentNode === mountHost ? anchor : null)
    }
    triggerBtnEl.classList.toggle('is-open', isOpen)
    triggerBtnEl.classList.toggle('is-live', isLive)
    triggerBtnEl.setAttribute('aria-expanded', String(isOpen && !snap.collapsed))
    clearEl(triggerBtnEl)
    if (isLive) {
      triggerBtnEl.appendChild(h('span', { class: `v5-m3b-rec-dot is-sm${snap.phase === 'paused' ? ' is-paused' : ''}` }, [], d))
      triggerBtnEl.appendChild(h('span', { class: 'v5-m3b-entry-time', text: formatMeetingDuration(snap.elapsedSec) }, [], d))
    } else {
      triggerBtnEl.appendChild(MEETING_ICONS.mic(d, 12))
      triggerBtnEl.appendChild(h('span', { class: 'v5-m3b-entry-label', text: '会议录音' }, [], d))
    }
    return triggerBtnEl
  }

  function buildAcousticTimeline(d, snap) {
    const totalSec = Math.max(snap.elapsedSec, 1)
    const bars = snap.amplitudeBars || []
    const isPaused = snap.phase === 'paused'
    const pinsLayer = h('div', { class: 'v5-m3b-pins-layer' }, [], d)
    const barsTrack = h('div', { class: 'v5-m3b-bars-track' }, [], d)
    const markedIdxSet = new Set()
    const visiblePins = (snap.bookmarks || []).slice(-4)
    const minLabelGap = Number(getWin()?.innerWidth || 1440) <= 520 ? 0.24 : 0.18
    const pinEntries = visiblePins.map((bm, idx) => {
      const sec = Math.max(0, Number(bm.offsetMs || 0) / 1000)
      const ratio = Math.min(0.94, Math.max(0.07, sec / totalSec))
      return { bm, idx, sec, ratio, plotRatio: ratio, showTsText: false }
    })
    // Enforce >= 5.5% visual spacing right-to-left so rapid consecutive ★ pins never touch
    for (let i = pinEntries.length - 2; i >= 0; i -= 1) {
      const nextPlot = pinEntries[i + 1].plotRatio
      if (nextPlot - pinEntries[i].plotRatio < 0.055) {
        pinEntries[i].plotRatio = Math.max(0.06, nextPlot - 0.055)
      }
    }
    let lastKept = 99
    for (let i = pinEntries.length - 1; i >= 0; i -= 1) {
      if (lastKept - pinEntries[i].plotRatio >= minLabelGap) {
        pinEntries[i].showTsText = true
        lastKept = pinEntries[i].plotRatio
      }
    }
    for (const { bm, idx, sec, plotRatio, showTsText } of pinEntries) {
      const pct = `${(plotRatio * 100).toFixed(1)}%`
      markedIdxSet.add(Math.min(Math.max(0, bars.length - 1), Math.floor(plotRatio * bars.length)))
      const edgeCls = plotRatio >= 0.84 ? ' is-edge-right' : plotRatio <= 0.14 ? ' is-edge-left' : ''
      const tsStr = formatMeetingDuration(sec)
      pinsLayer.appendChild(h('button', {
        type: 'button', class: `v5-m3b-pin${idx === pinEntries.length - 1 ? ' is-latest' : ''}${edgeCls}`,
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

  function buildCompletedCard(d, snap) {
    const info = snap.finalizedInfo
    if (!info) return null
    const subParts = [formatMeetingDuration(info.durationSeconds), `${info.speakerCount} 位发言人`]
    if (info.bookmarkCount > 0) subParts.push(`${info.bookmarkCount} 处重点`)
    return h('div', { class: 'v5-m3b-complete', role: 'status', 'aria-live': 'polite' }, [
      h('div', { class: 'v5-m3b-comp-top' }, [
        h('div', { class: 'v5-m3b-comp-copy' }, [
          h('span', { class: 'v5-m3b-comp-title' }, [h('span', { class: 'v5-m3b-sync-dot' }, [], d), h('span', { text: '会议纪要已归档至 01-原始资料/会议记录/' }, [], d)], d),
          h('span', { class: 'v5-m3b-comp-sub', text: subParts.join(' · ') }, [], d),
        ], d),
        h('button', { type: 'button', class: 'v5-m3b-ico-btn', 'aria-label': '关闭提示', on: { click: () => sessionCtrl.closeIdlePanels() } }, [MEETING_ICONS.close(d, 13)], d),
      ], d),
      h('div', { class: 'v5-m3b-comp-acts' }, [
        info.transcriptFileId ? h('button', { type: 'button', class: 'v5-m3b-ghost-btn', text: '查看纪要', on: { click: () => onOpenTranscriptFile?.(info) } }, [], d) : null,
        h('button', { type: 'button', class: 'v5-m3b-ghost-btn', text: '再录一场', on: { click: () => void sessionCtrl.startLiveRecording() } }, [], d),
        info.handedOff
          ? h('span', { class: 'v5-m3b-handed-ok', text: '已交给助手，请在右侧查收' }, [], d)
          : h('button', { type: 'button', class: 'v5-m3b-end-pill', disabled: snap.handoffBusy, dataset: { action: 'handoff-meeting' }, text: snap.handoffBusy ? '正在交接…' : '交给助手提炼需求变更', on: { click: () => void sessionCtrl.triggerHandoff() } }, [], d),
      ], d),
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
      snap.errorMessage ? h('p', { class: 'v5-m3b-inline-err', role: 'alert', text: snap.errorMessage }, [], d) : null,
      h('div', { class: 'v5-m3b-idle-foot' }, [
        h('span', { class: 'v5-m3b-cost-txt', text: formatMeetingCostHint(snap.estimate) }, [], d),
        h('span', { class: 'v5-m3b-consent-txt', text: '请确保参会各方知悉并同意本次录音与整理' }, [], d),
      ], d),
    ], d)
  }

  function buildActiveDeck(d, snap) {
    const isPaused = snap.phase === 'paused'
    const isFinalizing = snap.phase === 'finalizing'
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
    if (snap.silenceWarning && snap.phase === 'recording') {
      alerts.push(h('div', { class: 'v5-m3b-alert is-silence', role: 'alert' }, [h('span', { text: '已连续 10 秒未检测到声音，请检查麦克风' }, [], d)], d))
    }
    if (snap.interruptedNotice) alerts.push(h('div', { class: 'v5-m3b-alert is-info', role: 'status' }, [h('span', { text: snap.interruptedNotice }, [], d)], d))
    if (snap.session?.asrPausedReason) {
      alerts.push(h('div', { class: 'v5-m3b-alert is-info', role: 'status' }, [
        h('span', { text: '录音仍在安全保存中 · 实时整理已暂停' }, [], d),
        h('button', { type: 'button', class: 'v5-m3b-alert-act', text: '继续整理', on: { click: () => void sessionCtrl.retryPausedSession() } }, [], d),
      ], d))
    }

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
          !isFinalizing ? h('button', { type: 'button', class: 'v5-m3b-ico-btn', title: '收起为迷你胶囊', 'aria-label': '收起为迷你胶囊', dataset: { action: 'collapse-m3b' }, on: { click: () => sessionCtrl.setCollapsed(true) } }, [MEETING_ICONS.collapse(d, 12)], d) : null,
        ], d),
      ], d),
      ...alerts,
      buildAcousticTimeline(d, snap),
      h('div', { class: 'v5-m3b-transport' }, [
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
      ], d),
    ], d)
  }

  function renderDock({ force = false } = {}) {
    const d = getDoc()
    if (!d) return null
    const centerIsland = d.getElementById?.('v5-shell-center-island') || null
    const snap = lastSnap
    const showDock = isRepoContextActive() && snap.enabled !== false && (snap.phase !== 'idle' || Boolean(snap.recoverable))
    if (!centerIsland || !showDock) {
      lastStructuralSig = ''
      if (dockHostEl) { dockHostEl.classList.add('hidden'); clearEl(dockHostEl) }
      return null
    }
    const nextSig = computeStructuralSig(snap, discardConfirmArmed, dragOverActive)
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

    if (snap.phase === 'idle' && snap.recoverable) { dockHostEl.appendChild(buildRecoveryStrip(d, snap.recoverable)); return dockHostEl }
    if (snap.phase === 'completed' || snap.phase === 'handed_off') {
      const card = buildCompletedCard(d, snap)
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
      dockHostEl.appendChild(buildActiveDeck(d, snap))
    }
    return dockHostEl
  }

  function onKeyDownCapture(e) {
    if (!e || e.key !== 'Escape' || isBlockingModalOpen(getDoc())) return
    const snap = lastSnap
    if (snap.sheetOpen || ['launcher', 'completed', 'handed_off'].includes(snap.phase)) {
      if (sessionCtrl.closeIdlePanels()) { e.preventDefault?.(); e.stopImmediatePropagation?.() }
    }
  }

  function bindKeys() {
    const d = getDoc()
    if (!globalKeysBound && d?.addEventListener) { d.addEventListener('keydown', onKeyDownCapture, { capture: true }); globalKeysBound = true }
  }

  const unsub = sessionCtrl.subscribe((snap) => {
    lastSnap = snap
    if (!snap.recoverable) discardConfirmArmed = false
    if (!destroyed) { renderTrigger(); renderDock() }
  })

  bindKeys()
  return {
    sync: () => { if (!destroyed) { bindKeys(); lastSnap = sessionCtrl.getSnapshot(); renderTrigger(); renderDock({ force: true }) } },
    destroy: () => {
      if (destroyed) return
      destroyed = true; unsub()
      if (globalKeysBound) { getDoc()?.removeEventListener?.('keydown', onKeyDownCapture, { capture: true }); globalKeysBound = false }
      triggerBtnEl?.remove?.(); dockHostEl?.remove?.(); fileInputEl?.remove?.()
      triggerBtnEl = null; dockHostEl = null; fileInputEl = null
    },
    pickAudioFile,
    getTriggerEl: () => triggerBtnEl,
    getDockEl: () => dockHostEl,
  }
}
