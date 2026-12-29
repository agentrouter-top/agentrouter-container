// Swarm board snapshot merging, monotonic background-task deduplication & studio specialist hydration.

import { state } from './store.js'
import {
  areSameWaveDispatch,
  backgroundTaskDedupeKey,
  defaultActionVerbForTaskState,
  isDispatchStubTaskId,
  isGenericFallbackActionVerb,
  normalizeBackgroundTaskPrimitive,
  normalizeBackgroundTaskState,
  normalizeSwarmPost,
  parseIsoTimestampMs,
  pickEarlierIso,
  pickNewerIso,
  SAME_WAVE_STUB_MAX_SKEW_MS,
  sanitizeShortActionVerb,
  sanitizeV5InlineText,
} from './telemetry-normalize.js'

export function mergeSwarmBoardSnapshot(snapshot, s = state) {
  if (!snapshot || typeof snapshot !== 'object') return s.swarmBoardState
  const prev = s.swarmBoardState && typeof s.swarmBoardState === 'object' ? s.swarmBoardState : null
  const incomingPosts = Array.isArray(snapshot.posts)
    ? snapshot.posts.map((p, idx) => normalizeSwarmPost(p, idx + 1, snapshot.updatedAt)).filter(Boolean)
    : null
  const prevPosts = Array.isArray(prev?.posts) ? prev.posts : []
  let posts
  if (
    incomingPosts &&
    incomingPosts.length === 1 &&
    prevPosts.length > 0 &&
    incomingPosts[0].seq > prevPosts[prevPosts.length - 1].seq
  ) {
    posts = [...prevPosts, incomingPosts[0]].slice(-200)
  } else {
    const mergedPostsMap = new Map()
    for (const p of prevPosts) {
      if (p) mergedPostsMap.set(p.seq, p)
    }
    if (incomingPosts) {
      for (const p of incomingPosts) {
        mergedPostsMap.set(p.seq, p)
      }
    }
    posts = Array.from(mergedPostsMap.values())
      .sort((a, b) => a.seq - b.seq)
      .slice(-200)
  }

  const rawRoster = Array.isArray(snapshot.roster)
    ? snapshot.roster
    : Array.isArray(snapshot.rosterSnapshot)
      ? snapshot.rosterSnapshot
      : null
  const roster = rawRoster
    ? rawRoster
        .filter((m) => m && typeof m === 'object' && (m.name || m.role))
        .map((m) => ({
          name: sanitizeV5InlineText(m.name || m.role, 48),
          model: sanitizeV5InlineText(m.model || '', 48),
          status: ['working', 'waiting', 'done', 'stopped', 'error'].includes(
            String(m.status || m.state || '').toLowerCase(),
          )
            ? String(m.status || m.state).toLowerCase()
            : 'waiting',
          lastPostAgo: sanitizeV5InlineText(m.lastPostAgo || '', 24),
        }))
    : prev?.roster || []

  const rawOverview = snapshot.overview && typeof snapshot.overview === 'object' ? snapshot.overview : null
  const overview = rawOverview
    ? {
        percent: Number.isFinite(Number(rawOverview.percent))
          ? Math.max(0, Math.min(100, Math.round(Number(rawOverview.percent))))
          : prev?.overview?.percent ?? 0,
        doneMilestones: Number.isFinite(Number(rawOverview.doneMilestones))
          ? Math.max(0, Number(rawOverview.doneMilestones))
          : prev?.overview?.doneMilestones ?? 0,
        totalMilestones: Number.isFinite(Number(rawOverview.totalMilestones))
          ? Math.max(0, Number(rawOverview.totalMilestones))
          : prev?.overview?.totalMilestones ?? 0,
        streams: Array.isArray(rawOverview.streams)
          ? rawOverview.streams.map((st) => ({
              name: sanitizeV5InlineText(st?.name || st?.title || '', 48),
              done: Math.max(0, Number(st?.done ?? st?.completedTasks ?? 0) || 0),
              total: Math.max(0, Number(st?.total ?? st?.totalTasks ?? 0) || 0),
            }))
          : prev?.overview?.streams || [],
      }
    : prev?.overview || { percent: 0, doneMilestones: 0, totalMilestones: 0, streams: [] }

  const postCount = Math.max(
    Number(snapshot.postCount || 0) || 0,
    posts.length,
    prev?.postCount || 0,
  )

  s.swarmBoardState = {
    swarmId: String(snapshot.swarmId || prev?.swarmId || 'swarm_active'),
    title: sanitizeV5InlineText(snapshot.title || snapshot.goalTitle || prev?.title || '', 96),
    postCount,
    overview,
    roster,
    completedFolded: Array.isArray(snapshot.completedFolded)
      ? snapshot.completedFolded.map((n) => sanitizeV5InlineText(n, 48)).filter(Boolean)
      : prev?.completedFolded || [],
    posts,
    updatedAt: String(snapshot.updatedAt || prev?.updatedAt || new Date().toISOString()),
  }
  return s.swarmBoardState
}

export function upsertBackgroundTasks(rawTasks, { replace = false } = {}, s = state) {
  if (!Array.isArray(rawTasks)) return s.backgroundTasks
  const existingList = Array.isArray(s.backgroundTasks) ? s.backgroundTasks : []
  const orderedIds = replace ? [] : existingList.map((t) => t?.taskId).filter(Boolean)
  const nextById = replace
    ? new Map()
    : new Map(existingList.filter((t) => t && t.taskId).map((t) => [t.taskId, t]))

  const findDedupeMatch = (primitive, name, excludeId) => {
    const key = backgroundTaskDedupeKey(primitive, name)
    if (!key) return null
    for (const [id, item] of nextById.entries()) {
      if (id === excludeId || !item) continue
      if (backgroundTaskDedupeKey(item.primitive, item.name) === key) {
        return item
      }
    }
    return null
  }

  for (let idx = 0; idx < rawTasks.length; idx += 1) {
    const raw = rawTasks[idx]
    if (!raw || typeof raw !== 'object') continue
    const incomingId = String(raw.taskId || raw.role || raw.id || `task_${idx}`).trim()
    if (!incomingId) continue

    const primitive = normalizeBackgroundTaskPrimitive(raw.primitive)
    const taskState = normalizeBackgroundTaskState(raw.state)
    const exactPrev = nextById.get(incomingId) || null
    const name = sanitizeV5InlineText(raw.name || raw.label || exactPrev?.name || incomingId, 80)
    const dedupeMatch = exactPrev ? null : findDedupeMatch(primitive, name, incomingId)

    const incomingIsStub = isDispatchStubTaskId(incomingId)
    const matchIsStub = dedupeMatch ? isDispatchStubTaskId(dedupeMatch.taskId) : false

    // Case A: Stale `tc_frontdesk_*` dispatch stub collides with an existing real specialist/worker entry.
    // Never create a duplicate row, NEVER downgrade an active worker to `done`, and NEVER pull
    // an evening wave's `startedAt` back to a stale morning stub!
    if (dedupeMatch && incomingIsStub && !matchIsStub) {
      const incomingModel =
        raw.model && raw.model !== '' ? sanitizeV5InlineText(raw.model, 48) : null
      const stubStartIso = String(raw.startedAt || '')
      const dedupeStartMs = parseIsoTimestampMs(dedupeMatch.startedAt)
      const stubStartMs = parseIsoTimestampMs(stubStartIso)
      const stubBelongsToSameWave =
        dedupeMatch.state !== 'done' &&
        Number.isFinite(stubStartMs) &&
        (!Number.isFinite(dedupeStartMs) ||
          (stubStartMs <= dedupeStartMs && dedupeStartMs - stubStartMs <= SAME_WAVE_STUB_MAX_SKEW_MS))
      const patched = {
        ...dedupeMatch,
        model: dedupeMatch.model || incomingModel || null,
        startedAt: stubBelongsToSameWave
          ? pickEarlierIso(dedupeMatch.startedAt, stubStartIso)
          : dedupeMatch.startedAt,
      }
      nextById.set(dedupeMatch.taskId, patched)
      continue
    }

    // Decide canonical taskId & previous record to merge against
    let canonicalId = incomingId
    let prev = exactPrev
    if (dedupeMatch) {
      if (matchIsStub && !incomingIsStub) {
        // Case B: Real specialist/worker supersedes stale `tc_frontdesk_*` stub in-place!
        prev = dedupeMatch
        nextById.delete(dedupeMatch.taskId)
        const oldIdx = orderedIds.indexOf(dedupeMatch.taskId)
        if (oldIdx >= 0) {
          orderedIds[oldIdx] = canonicalId
        }
      } else {
        // Case C: Two entries with same (primitive, name) -> merge cleanly into existing slot
        canonicalId = dedupeMatch.taskId
        prev = dedupeMatch
      }
    }

    const incomingModel =
      raw.model !== undefined && raw.model !== null && raw.model !== ''
        ? sanitizeV5InlineText(raw.model, 48)
        : null
    const model = incomingModel || prev?.model || null

    const rawUpdatedAt = String(raw.updatedAt || '')
    const prevUpdatedAt = String(prev?.updatedAt || '')
    const prevMs = parseIsoTimestampMs(prevUpdatedAt)
    const incMs = parseIsoTimestampMs(rawUpdatedAt)
    const prevIsNewer = Number.isFinite(prevMs) && Number.isFinite(incMs) && prevMs > incMs

    const prevDispatchId = String(prev?.dispatchId || '').trim()
    const incomingDispatchId = String(raw.dispatchId || '').trim()
    const sameDispatch = areSameWaveDispatch(prevDispatchId, incomingDispatchId)

    // Monotonic guard: NEVER let an older event revert a newer `done` task back to `running`/older wave,
    // and NEVER let an older wave's event overwrite a newer running wave!
    if (prev && !matchIsStub && prevIsNewer && (prev.state === 'done' || sameDispatch === false)) {
      if (incomingModel && !prev.model) {
        nextById.set(canonicalId, { ...prev, model: incomingModel })
      }
      continue
    }

    // Live working/running specialist ALWAYS supersedes stale `done` stub; also avoid reverting newer state with older snapshot
    let resolvedState = taskState
    if (prev && matchIsStub && prev.state === 'done' && taskState !== 'done') {
      resolvedState = taskState
    } else if (
      prev &&
      prev.state === 'running' &&
      taskState === 'done' &&
      incomingIsStub &&
      !isDispatchStubTaskId(prev.taskId)
    ) {
      resolvedState = 'running'
    } else if (
      prev &&
      !matchIsStub &&
      prevIsNewer &&
      (raw._fromStudioSpecialist || taskState === 'done')
    ) {
      resolvedState = prev.state
    }

    const isNewWave = Boolean(
      prev &&
        !matchIsStub &&
        !prevIsNewer &&
        (sameDispatch === false || (prev.state === 'done' && resolvedState !== 'done')),
    )

    const candidateVerb = sanitizeShortActionVerb(raw.actionVerb || raw.summary || '', {
      state: resolvedState,
      taskType: raw.taskType || '',
      primitive,
    })

    // Preserve richer/fresher live worker `turn_trace` actionVerb when an older or generic studioStatus snapshot arrives
    let actionVerb = candidateVerb
    if (
      !isNewWave &&
      prev &&
      prev.state === resolvedState &&
      resolvedState === 'running' &&
      prev.actionVerb &&
      (prevIsNewer || (raw._fromStudioSpecialist && !isGenericFallbackActionVerb(prev.actionVerb)))
    ) {
      actionVerb = prev.actionVerb
    } else if (resolvedState === 'done' && prev && prev.state !== 'done') {
      actionVerb = defaultActionVerbForTaskState('done', raw.taskType || '', primitive)
    }

    const swarmPayload = raw.swarm && typeof raw.swarm === 'object' ? raw.swarm : prev?.swarm
    if (swarmPayload) {
      mergeSwarmBoardSnapshot(swarmPayload, s)
    }

    const incomingStepCount =
      Number.isFinite(Number(raw.stepCount)) && Number(raw.stepCount) > 0
        ? Math.floor(Number(raw.stepCount))
        : undefined
    const stepCount =
      incomingStepCount !== undefined ? incomingStepCount : isNewWave ? undefined : prev?.stepCount

    const rawStartedAt = String(raw.startedAt || raw.updatedAt || '')
    let startedAt
    if (isNewWave) {
      // New wave (dispatchId changed or done -> active): reset timer cleanly to the new wave's start!
      startedAt = rawStartedAt
    } else if (matchIsStub && !incomingIsStub && prev?.startedAt) {
      // Only inherit stub's startedAt if it belongs to the same recent wave (never a stale morning stub)
      const prevStartMs = parseIsoTimestampMs(prev.startedAt)
      const rawStartMs = parseIsoTimestampMs(rawStartedAt)
      startedAt =
        Number.isFinite(prevStartMs) &&
        Number.isFinite(rawStartMs) &&
        rawStartMs - prevStartMs > SAME_WAVE_STUB_MAX_SKEW_MS
          ? rawStartedAt
          : pickEarlierIso(prev.startedAt, rawStartedAt)
    } else {
      startedAt = pickEarlierIso(prev?.startedAt || '', rawStartedAt)
    }
    const updatedAt = isNewWave
      ? rawUpdatedAt || rawStartedAt
      : pickNewerIso(prevUpdatedAt, rawUpdatedAt)
    const resolvedDispatchId = isNewWave
      ? incomingDispatchId
      : incomingDispatchId || prevDispatchId

    const normalized = {
      taskId: canonicalId,
      primitive,
      name,
      model,
      actionVerb,
      state: resolvedState,
      startedAt,
      updatedAt,
      clickable: primitive === 'swarm',
      ...(resolvedDispatchId ? { dispatchId: resolvedDispatchId } : {}),
      ...(stepCount !== undefined ? { stepCount } : {}),
      ...(raw.postCount !== undefined
        ? { postCount: Math.max(0, Number(raw.postCount) || 0) }
        : prev?.postCount !== undefined
          ? { postCount: prev.postCount }
          : {}),
      ...(swarmPayload ? { swarm: swarmPayload } : {}),
    }
    nextById.set(canonicalId, normalized)
    if (!orderedIds.includes(canonicalId)) {
      orderedIds.push(canonicalId)
    }
  }

  s.backgroundTasks = orderedIds.map((id) => nextById.get(id)).filter(Boolean)
  return s.backgroundTasks
}

export function hydrateStudioSpecialistsIntoV5State(studioStatus, s = state) {
  const list = Array.isArray(studioStatus?.specialists) ? studioStatus.specialists : []
  if (list.length === 0) return false
  const normalizedTasks = []
  for (let idx = 0; idx < list.length; idx += 1) {
    const spec = list[idx]
    if (!spec || typeof spec !== 'object') continue
    if (spec.state === 'idle' && !spec.taskType && !spec.summary) continue
    const rawTaskType = String(spec.taskType || '')
    const pipeIdx = rawTaskType.indexOf('|')
    const rawPrimitive = pipeIdx >= 0 ? rawTaskType.slice(0, pipeIdx) : rawTaskType
    const rawModel = pipeIdx >= 0 ? rawTaskType.slice(pipeIdx + 1).trim() : ''
    const primitive = normalizeBackgroundTaskPrimitive(rawPrimitive)
    const taskState = normalizeBackgroundTaskState(spec.state)
    const startedAtCandidate = String(spec.dispatchId || '').trim()
    const isIsoDispatchId = Number.isFinite(parseIsoTimestampMs(startedAtCandidate))
    const startedAt = isIsoDispatchId
      ? startedAtCandidate
      : String(spec.updatedAt || studioStatus?.updatedAt || '')
    const semanticDispatchId = !isIsoDispatchId && startedAtCandidate ? startedAtCandidate : ''
    const postCount =
      primitive === 'swarm' && /^\d+$/.test(rawModel) ? Number(rawModel) : undefined
    if (postCount !== undefined && s.swarmBoardState) {
      s.swarmBoardState.postCount = Math.max(s.swarmBoardState.postCount || 0, postCount)
    }
    // NEVER use raw 150-char `spec.summary` task brief as `actionVerb`!
    // Pipe-encoded entries (`swarm|283`, `agent|Astra 6.3`, `cron|21:17:40`) carry short verbs (still length-guarded);
    // plain specialist dispatches (`analyze`, `draft`, `review`, `qa`, `audit`) map strictly to short 4–6 char verbs.
    const actionVerb =
      pipeIdx >= 0
        ? sanitizeShortActionVerb(spec.summary, {
            state: taskState,
            taskType: rawPrimitive,
            primitive,
          })
        : defaultActionVerbForTaskState(taskState, rawPrimitive, primitive)
    normalizedTasks.push({
      taskId: String(spec.role || `spec_${idx}`),
      primitive,
      name: String(spec.label || spec.role || primitive),
      model: rawModel || null,
      taskType: rawPrimitive,
      actionVerb,
      state: taskState,
      startedAt,
      updatedAt: String(spec.updatedAt || studioStatus?.updatedAt || ''),
      _fromStudioSpecialist: pipeIdx < 0,
      ...(semanticDispatchId ? { dispatchId: semanticDispatchId } : {}),
      ...(postCount !== undefined ? { postCount } : {}),
    })
  }
  if (normalizedTasks.length === 0) return false
  upsertBackgroundTasks(normalizedTasks, { replace: false }, s)
  return true
}
