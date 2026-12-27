// Pure-DOM Icons & Expandable Paper Sheet Panes for `M3-B` (`web/features/v5-meetings/meeting-ui-sheets.js`).
// Pure DOM element composition only · Zero nested boxes · Zero engineering jargon.

import { h, svgEl } from '../v5-extras/dom-utils.js'
import { formatMeetingDuration } from './meeting-helpers.js'

function iconSvg(paths, size, doc, opts = {}) {
  return svgEl(
    'svg',
    {
      width: String(size || 13), height: String(size || 13), viewBox: '0 0 24 24',
      fill: opts.fill || 'none', stroke: 'currentColor', 'stroke-width': String(opts.sw || 1.8),
      'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true',
    },
    paths.map((d) => svgEl('path', { d }, [], doc)),
    doc,
  )
}

export const MEETING_ICONS = {
  mic: (d, s = 13) => iconSvg(['M12 2a3 3 0 0 0-3 3v7a3 3 0 0 0 6 0V5a3 3 0 0 0-3-3Z', 'M19 10v2a7 7 0 0 1-14 0v-2', 'M12 19v3', 'M8 22h8'], s, d),
  upload: (d, s = 13) => iconSvg(['M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4', 'M17 8l-5-5-5 5', 'M12 3v12'], s, d),
  star: (d, s = 14) => iconSvg(['M12 2l3.09 6.26L22 9.27l-5 4.87 1.18 6.88L12 17.77l-6.18 3.25L7 14.14 2 9.27l6.91-1.01L12 2z'], s, d),
  pause: (d, s = 12) => iconSvg(['M6 4h4v16H6z', 'M14 4h4v16h-4z'], s, d, { fill: 'currentColor' }),
  play: (d, s = 12) => iconSvg(['M7 4l13 8-13 8V4z'], s, d, { fill: 'currentColor' }),
  stop: (d, s = 10) => iconSvg(['M6 6h12v12H6z'], s, d, { fill: 'currentColor' }),
  transcript: (d, s = 14) => iconSvg(['M4 6h16', 'M4 12h12', 'M4 18h8'], s, d, { sw: 1.9 }),
  collapse: (d, s = 12) => iconSvg(['M4 14h6v6', 'M20 10h-6V4', 'M14 10l7-7', 'M3 21l7-7'], s, d, { sw: 1.9 }),
  chevronU: (d, s = 12) => iconSvg(['M18 15l-6-6-6 6'], s, d, { sw: 2 }),
  chevronD: (d, s = 13) => iconSvg(['M6 9l6 6 6-6'], s, d, { sw: 2 }),
  close: (d, s = 13) => iconSvg(['M18 6L6 18', 'M6 6l12 12'], s, d, { sw: 1.9 }),
}

export function formatMeetingCostHint(estimate) {
  const yuan = Number(estimate?.estimatedYuanPerMin)
  const price = Number.isFinite(yuan) && yuan > 0 ? yuan.toFixed(2) : '0.12'
  return `约 ¥${price}/分钟 · 仅消耗任务额度，不影响日常对话`
}

function buildTranscriptFeed(d, snap) {
  if (!snap.segments || snap.segments.length === 0) {
    return h('div', { class: 'v5-m3b-empty' }, [
      h('p', { class: 'v5-m3b-empty-title', text: '实时记录已就绪' }, [], d),
      h('p', { class: 'v5-m3b-empty-sub', text: '参会人发言后，这里会自动按发言人呈现对话实录' }, [], d),
    ], d)
  }
  const bmSecs = (snap.bookmarks || []).map((b) => Math.round(b.offsetMs / 1000))
  return h('div', { class: 'v5-m3b-ed-feed' }, snap.segments.map((seg) => {
    const starred = bmSecs.some((sec) => Math.abs(sec - seg.startSec) <= 8)
    const isB = seg.speaker !== 'S01' && seg.speakerLabel !== '发言人 A'
    return h('div', { class: `v5-m3b-ed-row${starred ? ' is-starred' : ''}` }, [
      h('div', { class: 'v5-m3b-ed-ts-col' }, [
        h('span', { class: 'v5-m3b-ed-ts', text: formatMeetingDuration(seg.startSec) }, [], d),
        starred ? h('span', { class: 'v5-m3b-ed-star', text: '★' }, [], d) : null,
      ], d),
      h('div', { class: 'v5-m3b-ed-content' }, [
        h('span', { class: `v5-m3b-ed-spk${isB ? ' is-b' : ''}`, text: seg.speakerLabel || '发言人 A' }, [], d),
        h('div', { class: 'v5-m3b-ed-txt', text: seg.text }, [], d),
      ], d),
    ], d)
  }), d)
}

function buildBookmarksPane(d, snap, { sessionCtrl, getBookmarkDraft, setBookmarkDraft }) {
  const canAdd = snap.phase === 'recording' || snap.phase === 'paused'
  const form = canAdd
    ? h('form', {
        class: 'v5-m3b-bm-form',
        on: {
          submit: (e) => {
            e.preventDefault?.()
            const note = getBookmarkDraft().trim()
            setBookmarkDraft('')
            void sessionCtrl.addBookmark(note || '重点时刻', 'highlight')
          },
        },
      }, [
        h('input', {
          type: 'text', class: 'v5-m3b-bm-input', value: getBookmarkDraft(),
          placeholder: '记下此刻重点备注，回车打标…', 'aria-label': '重点备注',
          on: { input: (e) => setBookmarkDraft(e.target.value) },
        }, [], d),
        h('button', { type: 'submit', class: 'v5-m3b-bm-add', text: '★ 记重点' }, [], d),
      ], d)
    : null

  const list = snap.bookmarks?.length > 0
    ? h('div', { class: 'v5-m3b-ed-feed' }, snap.bookmarks.map((bm) =>
        h('div', { class: 'v5-m3b-ed-row is-starred' }, [
          h('div', { class: 'v5-m3b-ed-ts-col' }, [
            h('span', { class: 'v5-m3b-ed-ts', text: formatMeetingDuration(bm.offsetMs / 1000) }, [], d),
            h('span', { class: 'v5-m3b-ed-star', text: '★' }, [], d),
          ], d),
          h('div', { class: 'v5-m3b-bm-row-main' }, [
            h('span', { class: 'v5-m3b-ed-txt', text: bm.note || '重点时刻' }, [], d),
            h('button', {
              type: 'button', class: 'v5-m3b-bm-del', 'aria-label': '移除该重点标记', text: '×',
              on: { click: () => void sessionCtrl.removeBookmark(bm.id) },
            }, [], d),
          ], d),
        ], d),
      ), d)
    : h('div', { class: 'v5-m3b-empty' }, [
        h('p', { class: 'v5-m3b-empty-title', text: '暂无重点标记' }, [], d),
        h('p', { class: 'v5-m3b-empty-sub', text: '录音过程中轻点 ★ 按钮，会在时间轴刻下重点位置' }, [], d),
      ], d)

  return h('div', { class: 'v5-m3b-bm-pane' }, [form, list], d)
}

function buildImportPane(d, snap, { sessionCtrl, pickAudioFile, getDragOver, setDragOver }) {
  const imp = snap.importState
  const dropArea = h('div', {
    class: `v5-m3b-drop-area${getDragOver() ? ' is-over' : ''}`,
    role: 'button', tabindex: '0', 'aria-label': '拖入或点击选择手机录音文件',
    on: {
      click: () => { if (!imp.active) pickAudioFile() },
      keydown: (e) => { if ((e.key === 'Enter' || e.key === ' ') && !imp.active) { e.preventDefault?.(); pickAudioFile() } },
      dragover: (e) => { e.preventDefault?.(); setDragOver(true) },
      dragleave: () => setDragOver(false),
      drop: (e) => {
        e.preventDefault?.(); setDragOver(false)
        const f = e?.dataTransfer?.files?.[0]
        if (f) void sessionCtrl.importAudioFile(f)
      },
    },
  }, [
    h('span', { class: 'v5-m3b-drop-ico' }, [MEETING_ICONS.upload(d, 18)], d),
    h('span', { class: 'v5-m3b-drop-title', text: imp.active ? `正在导入：${imp.filename}` : '拖入手机录音文件，或点击选择' }, [], d),
    h('span', {
      class: 'v5-m3b-drop-sub',
      text: imp.active ? `上传整理进度 ${imp.progressPct}%` : '支持苹果语音备忘录（.m4a）、.mp3 等常见手机录音格式 · 最大 200 MB',
    }, [], d),
    imp.active
      ? h('div', { class: 'v5-m3b-prog-track' }, [h('div', { class: 'v5-m3b-prog-fill', style: { width: `${Math.max(8, imp.progressPct)}%` } }, [], d)], d)
      : null,
  ], d)

  return h('div', { class: 'v5-m3b-imp-pane' }, [
    dropArea,
    imp.error ? h('p', { class: 'v5-m3b-inline-err', role: 'alert', text: imp.error }, [], d) : null,
    h('div', { class: 'v5-m3b-cost-strip' }, [h('span', { class: 'v5-m3b-cost-txt', text: formatMeetingCostHint(snap.estimate) }, [], d)], d),
  ], d)
}

export function buildExpandableMeetingSheet(d, snap, hooks) {
  const tab = snap.sheetTab || 'live'
  const isIdle = snap.phase === 'launcher' || snap.phase === 'importing'
  const tabs = isIdle
    ? [
        h('button', { type: 'button', class: 'v5-m3b-sheet-tab', text: '现场录音', on: { click: () => hooks.sessionCtrl.setSheetOpen(false) } }, [], d),
        h('button', { type: 'button', class: 'v5-m3b-sheet-tab is-active', text: '导入手机录音' }, [], d),
      ]
    : [
        h('button', { type: 'button', class: `v5-m3b-sheet-tab${tab === 'live' ? ' is-active' : ''}`, dataset: { meetingTab: 'live' }, text: snap.segments.length > 0 ? `实时转写 · ${snap.segments.length}` : '实时转写', on: { click: () => hooks.sessionCtrl.setSheetTab('live') } }, [], d),
        h('button', { type: 'button', class: `v5-m3b-sheet-tab${tab === 'bookmarks' ? ' is-active' : ''}`, dataset: { meetingTab: 'bookmarks' }, text: snap.bookmarks.length > 0 ? `重点标记 · ${snap.bookmarks.length}` : '重点标记', on: { click: () => hooks.sessionCtrl.setSheetTab('bookmarks') } }, [], d),
        h('button', { type: 'button', class: `v5-m3b-sheet-tab${tab === 'import' ? ' is-active' : ''}`, dataset: { meetingTab: 'import' }, text: '导入音频', on: { click: () => hooks.sessionCtrl.setSheetTab('import') } }, [], d),
      ]
  const body = (tab === 'import' || isIdle)
    ? buildImportPane(d, snap, hooks)
    : tab === 'bookmarks'
      ? buildBookmarksPane(d, snap, hooks)
      : buildTranscriptFeed(d, snap)

  return h('div', { class: 'v5-m3b-sheet', role: 'dialog', 'aria-label': '会议实况与录音导入' }, [
    h('div', { class: 'v5-m3b-sheet-head' }, [
      h('div', { class: 'v5-m3b-sheet-tabs' }, tabs, d),
      h('button', { type: 'button', class: 'v5-m3b-ico-btn', 'aria-label': '收起面板', on: { click: () => hooks.sessionCtrl.setSheetOpen(false) } }, [MEETING_ICONS.chevronD(d, 14)], d),
    ], d),
    h('div', { class: 'v5-m3b-sheet-scroll' }, [body], d),
  ], d)
}
