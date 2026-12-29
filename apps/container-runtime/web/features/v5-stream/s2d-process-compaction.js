// S2-D Process Row Compaction Pipeline
// Pure Antigravity-CLI-grade compaction for a single S2-D turn rail (coalescing + thought consolidation + middle elision).

import { decodeV5ProcessEvent } from '../../kit/elements/cli-activity-stream.js'

const COALESCABLE_PROCESS_KINDS = new Set([
  'thought',
  'read',
  'command',
  'search',
  'write',
  'tool',
  'spawn',
  'message_subagent',
  'wait_subagent',
  'cron',
])

const GENERIC_TOOL_TARGETS = new Set(['推进当前处理步骤', '当前项目资料'])
const GENERIC_TOOL_VERBS = new Set(['执行操作', '执行了操作', '正在执行操作', '专项处理'])

function isPinnedProcessRow(row) {
  if (!row) return false
  return row.status !== 'done' || row.kind === 'canvas_focus' || row.kind === 'feedback'
}

export function stripLeadingVerbText(verb, text) {
  const s = String(text || '').trim()
  const v = String(verb || '').trim()
  if (!s) return ''
  if (v && s === v) return ''
  if (v && s.startsWith(v)) {
    return s.slice(v.length).replace(/^[\s·:：-]+/, '').trim()
  }
  return s
}

function extractConciseItemLabel(row) {
  if (!row) return ''
  const target = String(row.target || '').trim()
  const verb = String(row.verb || '').trim()
  const ctx = stripLeadingVerbText(verb, row.summary)
  if (row.kind === 'tool' || row.kind === 'cron') {
    if (target && !GENERIC_TOOL_TARGETS.has(target)) return target
    if (verb && !GENERIC_TOOL_VERBS.has(verb)) return verb
    return ctx || target || verb
  }
  return target || ctx || verb
}

function formatConciseTargetList(labels, maxUnique = 3) {
  const counts = new Map()
  for (const raw of labels) {
    const label = String(raw || '').trim()
    if (!label) continue
    counts.set(label, (counts.get(label) || 0) + 1)
  }
  if (counts.size === 0) return ''
  const formatted = []
  for (const [label, cnt] of counts.entries()) {
    formatted.push(cnt > 1 ? `${label} ×${cnt}` : label)
  }
  if (formatted.length <= maxUnique) {
    return formatted.join(', ')
  }
  return `${formatted.slice(0, maxUnique).join(', ')}, +${formatted.length - maxUnique}`
}

function isRoleLikeLabel(label) {
  const s = String(label || '').trim()
  if (!s) return false
  return (
    /专员|专才|官|师|负责人|主笔|撰稿|总控|顾问|auditor|writer|reviewer|checker|analyst|drafter|verifier|qa|lead|coordinator/i.test(
      s,
    ) || /^[a-z0-9]+-[a-z0-9-]+$/i.test(s)
  )
}

function wrapCompactItem(decoded) {
  const label = extractConciseItemLabel(decoded)
  return {
    ...decoded,
    rawCount: 1,
    rawTargets: label ? [label] : [],
    rawKindCounts: { [decoded.kind]: 1 },
    mergedEventIds: [decoded.eventId],
  }
}

function mergeCompactGroup(group) {
  if (group.length === 1) return group[0]

  const first = group[0]
  const last = group[group.length - 1]
  const kind = first.kind
  let totalRawCount = 0
  const allTargets = []
  const mergedEventIds = []
  const rawKindCounts = {}
  let totalDurationMs = 0
  let hasDuration = false

  for (const item of group) {
    totalRawCount += item.rawCount || 1
    if (Array.isArray(item.rawTargets)) allTargets.push(...item.rawTargets)
    if (Array.isArray(item.mergedEventIds)) mergedEventIds.push(...item.mergedEventIds)
    else if (item.eventId) mergedEventIds.push(item.eventId)
    for (const [k, cnt] of Object.entries(item.rawKindCounts || { [item.kind]: 1 })) {
      rawKindCounts[k] = (rawKindCounts[k] || 0) + cnt
    }
    if (item.durationMs !== null && item.durationMs !== undefined && Number.isFinite(Number(item.durationMs))) {
      totalDurationMs += Number(item.durationMs)
      hasDuration = true
    }
  }

  let verb = first.verb
  let groupedCtx = ''

  if (kind === 'thought') {
    verb = '思考了'
    for (let i = group.length - 1; i >= 0; i -= 1) {
      const candidate = String(group[i]?.summary || '').trim()
      if (candidate) {
        groupedCtx = candidate
        break
      }
    }
  } else {
    groupedCtx = formatConciseTargetList(allTargets, 3)
    if (kind === 'read') {
      verb = `查阅了 ${totalRawCount} 份文件`
    } else if (kind === 'command') {
      verb = `执行了 ${totalRawCount} 条命令`
    } else if (kind === 'search') {
      verb = `检索了 ${totalRawCount} 次资料`
    } else if (kind === 'write') {
      verb = `修订了 ${totalRawCount} 处文稿`
    } else if (kind === 'tool') {
      verb = `执行了 ${totalRawCount} 项操作`
    } else if (kind === 'spawn') {
      const roleLike = allTargets.length === 0 || allTargets.some(isRoleLikeLabel)
      verb = roleLike ? `派出了 ${totalRawCount} 位专才` : `协同了 ${totalRawCount} 项任务`
    } else if (kind === 'message_subagent') {
      verb = `已联络 ${totalRawCount} 位专才`
    } else if (kind === 'wait_subagent') {
      verb = `已收到 ${totalRawCount} 份回执`
    } else if (kind === 'cron') {
      verb = `执行了 ${totalRawCount} 次巡检`
    }
  }

  return {
    ...first,
    eventId: first.eventId,
    turnKey: first.turnKey || last.turnKey || '',
    kind,
    status: 'done',
    verb,
    target: kind === 'thought' ? '' : groupedCtx,
    summary: groupedCtx,
    durationMs: hasDuration ? Math.round(totalDurationMs) : null,
    startedAt: first.startedAt || last.startedAt || '',
    updatedAt: last.updatedAt || first.updatedAt || '',
    seq: last.seq || first.seq || 0,
    rawCount: totalRawCount,
    rawTargets: allTargets,
    rawKindCounts,
    mergedEventIds,
  }
}

function coalesceAdjacentRows(items) {
  const out = []
  let run = []

  const flushRun = () => {
    if (run.length === 0) return
    out.push(mergeCompactGroup(run))
    run = []
  }

  for (const item of items) {
    if (isPinnedProcessRow(item) || !COALESCABLE_PROCESS_KINDS.has(item.kind)) {
      flushRun()
      out.push(item)
      continue
    }
    if (run.length === 0 || run[0].kind === item.kind) {
      run.push(item)
    } else {
      flushRun()
      run = [item]
    }
  }
  flushRun()
  return out
}

/**
 * Pure Antigravity-CLI-grade compaction pipeline for a single S2-D turn rail:
 *   Step 1: Preserve live/pinned rows (`status !== 'done'`, `canvas_focus`, `feedback`).
 *   Step 2: Coalesce consecutive settled same-kind rows with concise `×k` / `+N` targets.
 *   Step 3: Consolidate scattered settled `thought` rows into the opening rail thought, then re-coalesce.
 *   Step 4: Fold middle settled rows (> 5 rows total) into one quiet non-expandable elision row (`<= 6` lines).
 */
export function compactS2dProcessRows(rows) {
  if (!Array.isArray(rows) || rows.length === 0) return []

  const normalized = []
  const seenEventIds = new Set()
  const seenFeedbackSeqs = new Set()
  const seenFeedbackSigs = new Set()
  for (const raw of rows) {
    const decoded = decodeV5ProcessEvent(raw)
    if (!decoded || !decoded.eventId || decoded.elided || decoded.kind === 'elided') continue
    if (seenEventIds.has(decoded.eventId)) continue
    if (decoded.kind === 'feedback') {
      const fSeq = Number(decoded.seq) || 0
      const fSig = `${decoded.verb || ''}|${decoded.summary || ''}`
      if ((fSeq > 0 && seenFeedbackSeqs.has(fSeq)) || seenFeedbackSigs.has(fSig)) continue
      if (fSeq > 0) seenFeedbackSeqs.add(fSeq)
      seenFeedbackSigs.add(fSig)
    }
    seenEventIds.add(decoded.eventId)
    normalized.push(wrapCompactItem(decoded))
  }
  if (normalized.length === 0) return []

  // Step 2: Consecutive same-kind coalescing (preserving pinned rows untouched)
  let items = coalesceAdjacentRows(normalized)

  // Step 3: Turn-level settled thought consolidation
  const settledThoughts = items.filter((r) => r.kind === 'thought' && r.status === 'done')
  const hasActiveThought = items.some((r) => r.kind === 'thought' && r.status !== 'done')
  if (settledThoughts.length >= 2 && (items.length > 3 || !hasActiveThought)) {
    const consolidatedThought = mergeCompactGroup(settledThoughts)
    const remaining = items.filter((r) => !(r.kind === 'thought' && r.status === 'done'))
    const recoalesced = coalesceAdjacentRows(remaining)
    items = [consolidatedThought, ...recoalesced]
  }

  // Step 4: Antigravity middle-elision folding when > 5 rows
  if (items.length > 5) {
    const headCount = items[0]?.kind === 'thought' ? 3 : 2
    const tailStart = items.length - 2
    if (tailStart > headCount) {
      const head = items.slice(0, headCount)
      const middle = items.slice(headCount, tailStart)
      const tail = items.slice(tailStart)

      const middlePinned = []
      const middleFoldable = []
      for (const row of middle) {
        if (isPinnedProcessRow(row)) middlePinned.push(row)
        else middleFoldable.push(row)
      }

      const totalRawActions = middleFoldable.reduce((sum, r) => sum + (r.rawCount || 1), 0)
      if (middleFoldable.length >= 1 && totalRawActions >= 2) {
        const counts = {}
        for (const r of middleFoldable) {
          for (const [k, cnt] of Object.entries(r.rawKindCounts || { [r.kind]: r.rawCount || 1 })) {
            counts[k] = (counts[k] || 0) + cnt
          }
        }
        const readCnt = counts.read || 0
        const cmdCnt = counts.command || 0
        const searchCnt = counts.search || 0
        const writeCnt = counts.write || 0
        const collabCnt =
          (counts.spawn || 0) + (counts.message_subagent || 0) + (counts.wait_subagent || 0)
        const toolCnt = (counts.tool || 0) + (counts.cron || 0)
        const thoughtCnt = counts.thought || 0

        const parts = []
        if (readCnt > 0) parts.push(`查阅 ${readCnt} 份`)
        if (cmdCnt > 0) parts.push(`命令 ${cmdCnt} 条`)
        if (searchCnt > 0) parts.push(`检索 ${searchCnt} 次`)
        if (writeCnt > 0) parts.push(`修订 ${writeCnt} 处`)
        if (collabCnt > 0) parts.push(`协作 ${collabCnt} 项`)
        if (toolCnt > 0) parts.push(`操作 ${toolCnt} 项`)
        if (thoughtCnt > 0) parts.push(`思考 ${thoughtCnt} 次`)

        const elidedText = `省略中间 ${totalRawActions} 项操作（${parts.join(' · ')}）…`
        const elidedRow = {
          eventId: `elided_${head[0]?.eventId || 'rail'}_${totalRawActions}`,
          turnKey: head[0]?.turnKey || '',
          kind: 'elided',
          status: 'elided',
          elided: true,
          elidedCount: totalRawActions,
          elidedGroups: middleFoldable.length,
          verb: '',
          target: '',
          summary: `… ${elidedText}`,
          elidedText,
          durationMs: null,
          startedAt: '',
          updatedAt: '',
          seq: 0,
        }
        items = [...head, elidedRow, ...middlePinned, ...tail]
      }
    }
  }

  return items
}
