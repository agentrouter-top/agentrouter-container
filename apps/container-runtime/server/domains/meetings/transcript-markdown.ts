// Clean Zero-Jargon `YYYY-MM-DD_<主题>_会议纪要.md` Renderer.
// Produces calm plain-business-Chinese meeting minutes with metadata table, starred bookmarks,
// speaker breakdown, and [MM:SS] diarized dialogue (ZERO internal IDs, storage paths, or jargon).
import {
  MEETING_BOOKMARK_TAG_LABELS,
  type MeetingBookmark,
  type MeetingSegment,
  type MeetingSourceKind,
  type MeetingSpeakerMap,
} from '@agentrouter-top/container-protocol'

export function formatTimestampMmSs(seconds: number): string {
  const clamped = Math.max(0, Math.floor(Number.isFinite(seconds) ? seconds : 0))
  const hours = Math.floor(clamped / 3600)
  const mins = Math.floor((clamped % 3600) / 60)
  const secs = clamped % 60
  if (hours > 0) {
    return `${String(hours).padStart(2, '0')}:${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`
  }
  return `${String(mins).padStart(2, '0')}:${String(secs).padStart(2, '0')}`
}

export function formatDurationChinese(seconds: number): string {
  const clamped = Math.max(0, Math.round(Number.isFinite(seconds) ? seconds : 0))
  if (clamped < 60) return `${clamped} 秒`
  const hours = Math.floor(clamped / 3600)
  const mins = Math.floor((clamped % 3600) / 60)
  const secs = clamped % 60
  if (hours > 0) {
    return secs > 0 ? `${hours} 小时 ${mins} 分 ${secs} 秒` : `${hours} 小时 ${mins} 分`
  }
  return secs > 0 ? `${mins} 分 ${secs} 秒` : `${mins} 分钟`
}

function escapeTableCell(raw: string, maxLen = 280): string {
  const cleaned = String(raw ?? '')
    .replace(/[\r\n]+/g, ' ')
    .replace(/\|/g, '｜')
    .replace(/\s{2,}/g, ' ')
    .trim()
  if (cleaned.length <= maxLen) return cleaned
  return `${cleaned.slice(0, maxLen - 1)}…`
}

function formatDateTimeLocal(iso: string): string {
  const d = new Date(iso)
  if (!Number.isFinite(d.getTime())) return iso.slice(0, 16).replace('T', ' ')
  // Render stable YYYY-MM-DD HH:mm (Asia/Shanghai UTC+8 business convention)
  const cn = new Date(d.getTime() + 8 * 3600 * 1000)
  const yyyy = cn.getUTCFullYear()
  const mm = String(cn.getUTCMonth() + 1).padStart(2, '0')
  const dd = String(cn.getUTCDate()).padStart(2, '0')
  const hh = String(cn.getUTCHours()).padStart(2, '0')
  const min = String(cn.getUTCMinutes()).padStart(2, '0')
  return `${yyyy}-${mm}-${dd} ${hh}:${min}`
}

function describeSourceKind(kind: MeetingSourceKind): string {
  if (kind === 'live_recording') return '现场会议录音'
  if (kind === 'file_import') return '音频文件导入'
  return '外部音频投递'
}

function findNearestSegmentForOffset(
  segments: readonly MeetingSegment[],
  offsetSec: number,
): MeetingSegment | null {
  if (segments.length === 0) return null
  let best: MeetingSegment | null = null
  let bestDist = Infinity
  for (const seg of segments) {
    if (offsetSec >= seg.startSec && offsetSec <= seg.endSec) {
      return seg
    }
    const dist = Math.min(Math.abs(offsetSec - seg.startSec), Math.abs(offsetSec - seg.endSec))
    if (dist < bestDist) {
      bestDist = dist
      best = seg
    }
  }
  return bestDist <= 30 ? best : null
}

export interface RenderMeetingTranscriptMarkdownInput {
  title: string
  sourceKind: MeetingSourceKind
  startedAt: string
  durationSeconds: number
  hasSourceAudio: boolean
  speakerMap: MeetingSpeakerMap
  segments: readonly MeetingSegment[]
  bookmarks: readonly MeetingBookmark[]
}

export function renderMeetingTranscriptMarkdown(
  input: RenderMeetingTranscriptMarkdownInput,
): string {
  const cleanTitle = input.title.trim() || '会议纪要'
  const sortedBookmarks = [...input.bookmarks].sort((a, b) => a.offsetMs - b.offsetMs)

  // Compute speaker speaking-time shares
  const durationBySpeaker = new Map<string, number>()
  let totalSpokenSec = 0
  for (const seg of input.segments) {
    const dur = Math.max(0.5, seg.endSec - seg.startSec)
    durationBySpeaker.set(seg.speaker, (durationBySpeaker.get(seg.speaker) ?? 0) + dur)
    totalSpokenSec += dur
  }
  const speakerIds = Array.from(
    new Set([...Object.keys(input.speakerMap), ...durationBySpeaker.keys()]),
  )
  const speakerCount = speakerIds.length

  const summaryParts: string[] = []
  if (speakerCount > 0) summaryParts.push(`共 ${speakerCount} 位发言人`)
  if (sortedBookmarks.length > 0) summaryParts.push(`${sortedBookmarks.length} 处重点标记`)
  const captureSummary =
    summaryParts.length > 0
      ? `${describeSourceKind(input.sourceKind)}（${summaryParts.join(' · ')}）`
      : describeSourceKind(input.sourceKind)

  const lines: string[] = [
    `# ${cleanTitle}`,
    '',
    '| 会议信息 | 内容 |',
    '| --- | --- |',
    `| 记录时间 | ${formatDateTimeLocal(input.startedAt)}（时长 ${formatDurationChinese(input.durationSeconds)}） |`,
    `| 采集方式 | ${captureSummary} |`,
    `| 关联音频 | ${input.hasSourceAudio ? '已归档原声录音（支持点击时间戳回听定位）' : '仅保留文字纪要'} |`,
  ]

  if (sortedBookmarks.length > 0) {
    lines.push('', '## 重点标记速览（会议现场标星）', '')
    lines.push('| 时间 | 分类 | 现场备注 | 原声摘录 |')
    lines.push('| --- | --- | --- | --- |')
    for (const bk of sortedBookmarks) {
      const offsetSec = bk.offsetMs / 1000
      const ts = formatTimestampMmSs(offsetSec)
      const tagLabel = MEETING_BOOKMARK_TAG_LABELS[bk.tag] ?? '★ 重点'
      const note = bk.note.trim() ? escapeTableCell(bk.note, 140) : '—'
      const near = findNearestSegmentForOffset(input.segments, offsetSec)
      const excerpt = near
        ? `${escapeTableCell(input.speakerMap[near.speaker]?.displayName ?? near.speakerLabel, 32)}：「${escapeTableCell(near.text, 120)}」`
        : '—'
      lines.push(`| \`[${ts}]\` | ${tagLabel} | ${note} | ${excerpt} |`)
    }
  }

  if (speakerCount > 0) {
    lines.push('', '## 发言人对照表', '')
    const orderedSpeakers = [...speakerIds].sort(
      (a, b) => (durationBySpeaker.get(b) ?? 0) - (durationBySpeaker.get(a) ?? 0),
    )
    for (const spkId of orderedSpeakers) {
      const label = input.speakerMap[spkId]?.displayName ?? spkId
      const sec = durationBySpeaker.get(spkId) ?? 0
      const pct = totalSpokenSec > 0 ? Math.round((sec / totalSpokenSec) * 100) : 0
      lines.push(
        totalSpokenSec > 0 && pct > 0
          ? `- **${escapeTableCell(label, 64)}**（约 ${pct}% 发言时长）`
          : `- **${escapeTableCell(label, 64)}**`,
      )
    }
  }

  lines.push('', '## 完整会议实录（带时间戳）', '')
  if (input.segments.length === 0) {
    lines.push('_本次录音未检测到有效人声内容。_')
  } else {
    // Map bookmarks to nearest segment ID so inline badges appear cleanly
    const bookmarkTagsBySegId = new Map<string, string[]>()
    for (const bk of sortedBookmarks) {
      const near = findNearestSegmentForOffset(input.segments, bk.offsetMs / 1000)
      if (!near) continue
      const list = bookmarkTagsBySegId.get(near.id) ?? []
      const label = MEETING_BOOKMARK_TAG_LABELS[bk.tag] ?? '★ 重点'
      if (!list.includes(label)) list.push(label)
      bookmarkTagsBySegId.set(near.id, list)
    }

    for (const seg of input.segments) {
      const ts = formatTimestampMmSs(seg.startSec)
      const spkLabel = input.speakerMap[seg.speaker]?.displayName ?? seg.speakerLabel ?? seg.speaker
      const tags = bookmarkTagsBySegId.get(seg.id)
      const tagSuffix = tags && tags.length > 0 ? ` ${tags.map((t) => `\`${t}\``).join(' ')}` : ''
      lines.push(`**[${ts}] ${spkLabel}**${tagSuffix}：${seg.text}`)
      lines.push('')
    }
  }

  return `${lines.join('\n').trimEnd()}\n`
}

export function buildMeetingArchiveFilename(params: {
  title: string
  startedAt: string
  template?: string
}): string {
  const d = new Date(params.startedAt)
  const cn = Number.isFinite(d.getTime()) ? new Date(d.getTime() + 8 * 3600 * 1000) : new Date()
  const dateStr = `${cn.getUTCFullYear()}-${String(cn.getUTCMonth() + 1).padStart(2, '0')}-${String(cn.getUTCDate()).padStart(2, '0')}`
  const safeTitle = (params.title || '会议记录')
    .replace(/[\\/:*?"<>|\u0000-\u001f]+/g, '_')
    .replace(/\s+/g, '_')
    .replace(/^_+|_+$/g, '')
    .slice(0, 64) || '会议记录'
  const tpl = params.template?.trim() || '{date}_{title}_会议纪要.md'
  let name = tpl.replace(/\{date\}/g, dateStr).replace(/\{title\}/g, safeTitle)
  if (!name.toLowerCase().endsWith('.md')) name += '.md'
  return name
}
