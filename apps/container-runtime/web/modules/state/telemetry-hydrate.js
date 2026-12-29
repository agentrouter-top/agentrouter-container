// V5 event stream telemetry hydration (turn_trace, cli_thought, process_event, swarm & batch replay).

import { state, V5_VALID_PROCESS_STATUSES } from './store.js'
import {
  defaultV5ProcessVerb,
  deriveWorkerVerbFromTraceRows,
  normalizeSwarmPost,
  normalizeV5ProcessKind,
  normalizeV5ProcessStatus,
  normalizeV5TurnTraceStats,
  parseOptionalDurationMs,
  pickEarlierIso,
  sanitizeV5InlineText,
  sanitizeV5ThoughtExcerpt,
  tryParseJsonObject,
} from './telemetry-normalize.js'
import {
  hydrateStudioSpecialistsIntoV5State,
  mergeSwarmBoardSnapshot,
  upsertBackgroundTasks,
} from './telemetry-tasks-swarm.js'

function upsertS2dProcessRow(row, s = state) {
  if (!row || !row.eventId) return null
  if (!s.s2dProcessRowsById || typeof s.s2dProcessRowsById !== 'object') {
    s.s2dProcessRowsById = {}
  }
  if (!Array.isArray(s.s2dProcessRowOrder)) {
    s.s2dProcessRowOrder = []
  }
  const existing = s.s2dProcessRowsById[row.eventId]
  const lane =
    row.lane ||
    existing?.lane ||
    (/^(?:trace_wk_|wk_)/i.test(String(row.eventId || '')) ? 'worker' : 'frontdesk')
  const merged = {
    eventId: row.eventId,
    turnKey: row.turnKey || existing?.turnKey || '',
    lane,
    kind: row.kind || existing?.kind || 'read',
    status: row.status || existing?.status || 'running',
    verb: row.verb || existing?.verb || defaultV5ProcessVerb(row.kind || 'read', row.status || 'running'),
    target: row.target !== undefined ? row.target : existing?.target || '',
    summary: row.summary || existing?.summary || '',
    fullText: row.fullText || existing?.fullText || row.summary || '',
    durationMs: row.durationMs !== null && row.durationMs !== undefined ? row.durationMs : existing?.durationMs ?? null,
    targetFileId: row.targetFileId || existing?.targetFileId || null,
    startedAt: existing?.startedAt || row.startedAt || row.updatedAt || '',
    updatedAt: row.updatedAt || existing?.updatedAt || '',
    seq: Number.isFinite(Number(row.seq)) ? Number(row.seq) : existing?.seq ?? 0,
  }
  s.s2dProcessRowsById[row.eventId] = merged
  if (!existing && !s.s2dProcessRowOrder.includes(row.eventId)) {
    s.s2dProcessRowOrder.push(row.eventId)
  }
  return merged
}

export function hydrateV5EventIntoState(evt, s = state) {
  if (!evt || typeof evt !== 'object') return { changed: false, kind: null }
  const p = evt.payload && typeof evt.payload === 'object' ? evt.payload : evt
  const envelopeKind = String(p?.kind || '')
  const isTeamActivity = envelopeKind === 'team_activity'
  const effectiveKind = isTeamActivity ? String(p.taskType || '') : envelopeKind
  const createdAt = String(evt.createdAt || p.updatedAt || p.timestamp || '')
  const seq = Number.isFinite(Number(evt.seq)) ? Number(evt.seq) : 0

  if (effectiveKind === 'turn_trace') {
    const traceId = String(p.dispatchId || p.traceId || evt.id || `trace_${seq || Date.now()}`)
    const parsed =
      (Array.isArray(p.rows) ? p : null) ||
      tryParseJsonObject(p.summary) ||
      null
    if (!parsed || !Array.isArray(parsed.rows)) {
      return { changed: false, kind: null }
    }
    const turnKey = String(parsed.turnKey || p.waveId || p.turnKey || '')
    const normalizedRows = []
    for (let i = 0; i < parsed.rows.length; i += 1) {
      const r = parsed.rows[i]
      if (!r || typeof r !== 'object') continue
      if (r.elided === true || r.kind === 'elided') {
        const sum = sanitizeV5InlineText(r.summary || '', 180)
        normalizedRows.push({
          eventId: String(r.id || r.eventId || `elided_${traceId}_${i}`),
          turnKey,
          kind: 'elided',
          status: 'elided',
          elided: true,
          elidedCount: Number.isFinite(Number(r.elidedCount)) ? Number(r.elidedCount) : 0,
          verb: '',
          target: '',
          summary: sum,
          elidedText: sum.replace(/^…\s*/, ''),
          durationMs: null,
          startedAt: '',
          updatedAt: createdAt,
          seq,
        })
        continue
      }
      const kind = normalizeV5ProcessKind(r.kind)
      const status = normalizeV5ProcessStatus(r.status)
      const verb = sanitizeV5InlineText(r.verb, 60) || defaultV5ProcessVerb(kind, status)
      const target = sanitizeV5InlineText(r.target || '', 120)
      const summary =
        kind === 'thought'
          ? sanitizeV5ThoughtExcerpt(r.summary || target, 140)
          : sanitizeV5InlineText(r.summary || target, 180)
      normalizedRows.push({
        eventId: String(r.id || r.eventId || `${traceId}_${i}`),
        turnKey,
        kind,
        status,
        verb,
        target,
        summary,
        durationMs: parseOptionalDurationMs(r.durationMs),
        startedAt: String(r.startedAt || createdAt),
        updatedAt: String(r.updatedAt || createdAt),
        targetFileId: r.targetFileId || null,
        basename: r.basename ? sanitizeV5InlineText(r.basename, 120) : null,
        section: r.section ? sanitizeV5InlineText(r.section, 60) : null,
        page: Number.isInteger(Number(r.page)) && Number(r.page) > 0 ? Number(r.page) : null,
        canvasView: r.canvasView ? String(r.canvasView) : null,
        resumable: Boolean(r.resumable),
        seq,
      })
    }
    if (!s.s2dTurnTracesById || typeof s.s2dTurnTracesById !== 'object') {
      s.s2dTurnTracesById = {}
    }
    const isWorkerTrace =
      String(p.lane || '').trim().toLowerCase() === 'worker' || /^trace_wk_/i.test(traceId)
    const lane = isWorkerTrace ? 'worker' : 'frontdesk'
    const stats = normalizeV5TurnTraceStats(parsed.stats || p.stats)
    s.s2dTurnTracesById[traceId] = {
      traceId,
      turnKey,
      lane,
      rows: normalizedRows,
      ...(stats ? { stats } : {}),
      updatedAt: createdAt,
      seq,
    }
    if (isWorkerTrace) {
      const workerRole = String(p.agentRole || evt.actor?.agentRole || '').trim()
      const workerLabel = String(
        p.agentLabel || evt.actor?.agentLabel || evt.actor?.name || workerRole || traceId,
      ).trim()
      const rawStatus = String(p.status || '').trim().toLowerCase()
      const anyRowRunning = normalizedRows.some((r) => r && r.status === 'running')
      const anyRowWaiting = normalizedRows.some((r) => r && r.status === 'waiting')
      const workerTaskState =
        rawStatus === 'done' || (!anyRowRunning && !anyRowWaiting && rawStatus !== 'working')
          ? 'done'
          : rawStatus === 'reviewing' || anyRowWaiting
            ? 'waiting'
            : 'running'
      const workerVerb = deriveWorkerVerbFromTraceRows(normalizedRows, workerTaskState)
      let workerStartedAt = createdAt
      for (const r of normalizedRows) {
        if (r && !r.elided && r.startedAt) {
          workerStartedAt = pickEarlierIso(workerStartedAt, r.startedAt)
        }
      }
      upsertBackgroundTasks(
        [
          {
            taskId: workerRole || traceId,
            dispatchId: traceId,
            primitive: 'agent',
            name: workerLabel,
            actionVerb: workerVerb,
            state: workerTaskState,
            startedAt: workerStartedAt,
            updatedAt: createdAt,
            ...(stats && stats.total > 0 ? { stepCount: stats.total } : {}),
          },
        ],
        { replace: false },
        s,
      )
    }
    return { changed: true, kind: isWorkerTrace ? 'background_tasks' : 'turn_trace', traceId }
  }

  if (effectiveKind === 'cli_thought') {
    const eventId = String(
      p.dispatchId || p.eventId || p.thoughtId || evt.id || `th_${seq || Date.now()}`,
    )
    const lane =
      String(p.lane || '').trim().toLowerCase() === 'worker' || /^(?:trace_wk_|wk_)/i.test(eventId)
        ? 'worker'
        : 'frontdesk'
    const parts = String(p.targetScope || '').split('|')
    const has4Part = parts.length >= 4 && V5_VALID_PROCESS_STATUSES.has(parts[1])
    const status = has4Part ? parts[1] : normalizeV5ProcessStatus(p.status)
    const durationMs = has4Part
      ? parseOptionalDurationMs(parts[3])
      : parseOptionalDurationMs(p.durationMs ?? p.targetScope)
    const verb = (has4Part && parts[2]) || defaultV5ProcessVerb('thought', status)
    const summary = sanitizeV5ThoughtExcerpt(isTeamActivity ? p.targetSection || p.summary : p.summary || p.fullText, 140)
    const fullText = sanitizeV5InlineText(isTeamActivity ? p.summary || p.targetSection : p.fullText || p.summary, 600)
    const startedAt =
      p.startedAt ||
      (durationMs !== null && Number.isFinite(Date.parse(createdAt))
        ? new Date(Date.parse(createdAt) - durationMs).toISOString()
        : createdAt)
    upsertS2dProcessRow(
      {
        eventId,
        turnKey: String(p.waveId || p.turnKey || ''),
        lane,
        kind: 'thought',
        status,
        verb,
        target: '',
        summary: summary || fullText,
        fullText: fullText || summary,
        durationMs,
        startedAt,
        updatedAt: createdAt,
        seq,
      },
      s,
    )
    return { changed: true, kind: 'process_event', eventId }
  }

  if (
    effectiveKind === 'process_event' ||
    effectiveKind === 'cli_action' ||
    effectiveKind === 'canvas_focus' ||
    effectiveKind === 'feedback'
  ) {
    const eventId = String(
      p.dispatchId || p.eventId || p.actionId || evt.id || `pe_${seq || Date.now()}`,
    )
    const lane =
      String(p.lane || '').trim().toLowerCase() === 'worker' || /^(?:trace_wk_|wk_)/i.test(eventId)
        ? 'worker'
        : 'frontdesk'
    const parts = String(p.targetScope || '').split('|')
    const has4Part = parts.length >= 4 && V5_VALID_PROCESS_STATUSES.has(parts[1])
    let processKind
    let status
    let verb
    let durationMs = null

    if (has4Part) {
      processKind = normalizeV5ProcessKind(parts[0], effectiveKind)
      status = parts[1]
      verb = sanitizeV5InlineText(parts[2], 60) || defaultV5ProcessVerb(processKind, status)
      durationMs = parseOptionalDurationMs(parts[3])
    } else if (!isTeamActivity && effectiveKind === 'process_event') {
      processKind = normalizeV5ProcessKind(p.processKind, effectiveKind)
      status = normalizeV5ProcessStatus(p.status)
      verb = sanitizeV5InlineText(p.verb, 60) || defaultV5ProcessVerb(processKind, status)
      durationMs = parseOptionalDurationMs(p.durationMs)
    } else {
      processKind = normalizeV5ProcessKind(parts[0] || p.category, effectiveKind)
      status = normalizeV5ProcessStatus(p.status)
      verb = sanitizeV5InlineText(parts[1] || p.verb, 60) || defaultV5ProcessVerb(processKind, status)
      durationMs = parseOptionalDurationMs(parts[2] ?? p.durationMs)
    }

    const target = sanitizeV5InlineText(isTeamActivity ? p.targetSection : p.target || p.targetSection, 120)
    const summary = sanitizeV5InlineText(p.summary || target, 200)
    upsertS2dProcessRow(
      {
        eventId,
        turnKey: String(p.waveId || p.turnKey || ''),
        lane,
        kind: processKind,
        status,
        verb,
        target,
        summary,
        fullText: summary,
        durationMs,
        targetFileId: p.targetFileId || null,
        startedAt: p.startedAt || createdAt,
        updatedAt: createdAt,
        seq,
      },
      s,
    )
    return { changed: true, kind: 'process_event', eventId }
  }

  if (effectiveKind === 'background_tasks') {
    const parsed = tryParseJsonObject(p.summary)
    const tasks = Array.isArray(p.tasks)
      ? p.tasks
      : Array.isArray(parsed)
        ? parsed
        : Array.isArray(parsed?.tasks)
          ? parsed.tasks
          : null
    if (tasks) {
      upsertBackgroundTasks(tasks, { replace: false }, s)
      return { changed: true, kind: 'background_tasks' }
    }
    return { changed: false, kind: null }
  }

  if (effectiveKind === 'swarm_snapshot' || effectiveKind === 'swarm_board_snapshot') {
    const rawSnap =
      (p.snapshot && typeof p.snapshot === 'object' ? p.snapshot : null) ||
      tryParseJsonObject(p.summary) ||
      (p.overview || p.roster || p.posts ? p : null)
    if (rawSnap && typeof rawSnap === 'object') {
      mergeSwarmBoardSnapshot(
        {
          ...rawSnap,
          updatedAt: rawSnap.updatedAt || createdAt,
        },
        s,
      )
      return { changed: true, kind: 'swarm_board' }
    }
    return { changed: false, kind: null }
  }

  if (effectiveKind === 'swarm_post' || effectiveKind === 'swarm_board_post') {
    const parsed = tryParseJsonObject(p.summary)
    const rawPost =
      (p.post && typeof p.post === 'object' ? p.post : null) ||
      (parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? parsed : null) ||
      (p.summary
        ? {
            seq: seq || (s.swarmBoardState?.posts?.length || 0) + 1,
            who: p.agentLabel || p.agentRole || 'member',
            detail: p.summary,
            preview: p.summary,
            tag: p.status === 'done' ? 'done' : '',
            timestamp: createdAt,
          }
        : null)
    const post = normalizeSwarmPost(rawPost, seq, createdAt)
    if (post) {
      mergeSwarmBoardSnapshot(
        {
          ...(rawPost?.swarmId ? { swarmId: rawPost.swarmId } : {}),
          ...(rawPost?.title ? { title: rawPost.title } : {}),
          ...(rawPost?.overview ? { overview: rawPost.overview } : {}),
          ...(Array.isArray(rawPost?.roster) ? { roster: rawPost.roster } : {}),
          posts: [post],
          updatedAt: createdAt,
        },
        s,
      )
      return { changed: true, kind: 'swarm_board' }
    }
    return { changed: false, kind: null }
  }

  return { changed: false, kind: null }
}

export function resetV5TurnTelemetryState(s = state) {
  s.s2dProcessRowsById = {}
  s.s2dProcessRowOrder = []
  s.s2dTurnTracesById = {}
  s.backgroundTasks = []
  s.swarmBoardState = null
  s.lastCanvasFocus = null
}

export function hydrateV5EventsBatch(events = [], studioStatus = null, s = state) {
  resetV5TurnTelemetryState(s)
  for (const evt of Array.isArray(events) ? events : []) {
    hydrateV5EventIntoState(evt, s)
  }
  if (studioStatus) {
    hydrateStudioSpecialistsIntoV5State(studioStatus, s)
  }
  return {
    s2dProcessRowsById: s.s2dProcessRowsById,
    s2dProcessRowOrder: s.s2dProcessRowOrder,
    s2dTurnTracesById: s.s2dTurnTracesById,
    backgroundTasks: s.backgroundTasks,
    swarmBoardState: s.swarmBoardState,
  }
}
