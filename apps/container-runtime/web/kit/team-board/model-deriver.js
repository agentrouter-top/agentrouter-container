// Pure headless selector unifying team board posts, snapshots, protocol events, and studioStatus.

import { MAX_ACTIVITY_STEPS, MAX_BOARD_POSTS } from './constants-and-labels.js'
import { createBoardFrameIngestor } from './frame-ingestor.js'
import {
  buildSpecialistLabelMap,
  normalizeDirectBoardPost,
  normalizeRosterList,
  sanitizeTeamBoardText,
} from './sanitizer.js'

const STATE_RANK = { working: 0, waiting: 1, done: 2, error: 3, stopped: 4 }

function mergeStudioStatus(snap, studioStatus, labelMap) {
  if (!studioStatus || typeof studioStatus !== 'object') return
  if (
    studioStatus.taskType === 'swarm' ||
    String(studioStatus.activeWave?.waveId || '').startsWith('swarm_')
  ) {
    snap.detectedMode = 'swarm'
  }
  const studioGoal = sanitizeTeamBoardText(
    studioStatus.activeWave?.summary || studioStatus.summary || '',
    80,
  )
  if (studioGoal && !snap.goalTitle) {
    snap.goalTitle = studioGoal
  }
  if (Array.isArray(studioStatus.specialists) && studioStatus.specialists.length > 0) {
    const fromStudio = normalizeRosterList(studioStatus.specialists, labelMap)
    for (const member of fromStudio) {
      snap.rosterByKey.set(member.name.toLowerCase(), member)
    }
  }
  if (
    snap.latestThreads.length === 0 &&
    studioStatus.activeWave &&
    Number(studioStatus.activeWave.totalJobs) > 0
  ) {
    const total = Math.max(1, Number(studioStatus.activeWave.totalJobs))
    const done = Math.max(0, Math.min(total, Number(studioStatus.activeWave.completedJobs || 0)))
    const progress = Math.round((done / total) * 100)
    snap.latestThreads = [
      {
        id: String(studioStatus.activeWave.waveId || 'active_wave'),
        title: studioGoal || '协同交付进度',
        progress,
        completedTasks: done,
        totalTasks: total,
      },
    ]
  }
}

export function deriveTeamBoardModel({
  events = [],
  studioStatus = null,
  boardPosts = [],
  boardSnapshot = null,
  definition = null,
  collaborationMode = null,
} = {}) {
  const labelMap = buildSpecialistLabelMap(definition)
  const ingestor = createBoardFrameIngestor({ labelMap, collaborationMode })

  for (const evt of Array.isArray(events) ? events : []) {
    ingestor.ingestFrame(evt)
  }
  for (const post of Array.isArray(boardPosts) ? boardPosts : []) {
    if (post?.kind === 'swarm_board_post' || post?.kind === 'swarm_board_snapshot') {
      ingestor.ingestFrame(post)
    } else {
      const normalized = normalizeDirectBoardPost(post, null, labelMap)
      if (normalized) ingestor.upsertPost(normalized)
    }
  }
  if (boardSnapshot && typeof boardSnapshot === 'object') {
    ingestor.ingestFrame(
      boardSnapshot.kind === 'swarm_board_snapshot'
        ? boardSnapshot
        : { kind: 'swarm_board_snapshot', snapshot: boardSnapshot },
    )
  }

  const snap = ingestor.getSnapshot()
  mergeStudioStatus(snap, studioStatus, labelMap)

  const posts = Array.from(snap.postsByKey.values())
    .sort((a, b) => a.seq - b.seq)
    .slice(-MAX_BOARD_POSTS)

  const roster = Array.from(snap.rosterByKey.values()).sort((a, b) => {
    const diff = (STATE_RANK[a.state] ?? 5) - (STATE_RANK[b.state] ?? 5)
    if (diff !== 0) return diff
    return a.label.localeCompare(b.label)
  })

  const activitySteps = Array.from(snap.activityStepsByKey.values()).slice(-MAX_ACTIVITY_STEPS)
  const nonWarnActivitySteps = activitySteps.filter((s) => s.status !== 'warn')
  const hasRunningActivityStep = nonWarnActivitySteps.some((s) => s.status === 'running')
  const completedActivitySteps = nonWarnActivitySteps.filter((s) => s.status === 'done')

  const workingCount = roster.filter((m) => m.state === 'working').length
  const onlineCount = roster.filter((m) => m.state === 'working' || m.state === 'waiting').length
  const doneCount = roster.filter((m) => m.state === 'done').length
  const mode = snap.detectedMode || (collaborationMode === 'swarm' ? 'swarm' : 'teamwork')
  const active =
    studioStatus?.state === 'running' ||
    snap.latestSnapshotActive === true ||
    workingCount > 0 ||
    hasRunningActivityStep

  const latestPost = posts.length > 0 ? posts[posts.length - 1] : null
  const hasActivity = Boolean(active || posts.length > 0)

  return {
    mode,
    active,
    hasActivity,
    isVisible: hasActivity && (posts.length > 0 || roster.length > 0),
    goalTitle: snap.goalTitle || (mode === 'swarm' ? '专家团实时协同作战' : '团队实时协同进展'),
    goalLine: snap.goalLine,
    roster,
    threads: snap.latestThreads,
    posts,
    latestPost,
    activitySteps,
    cliThoughts: activitySteps
      .filter((s) => s.kind === 'cli_thought')
      .map((s) => ({ ...s, status: s.status === 'running' ? 'thinking' : s.status })),
    cliActions: activitySteps.filter((s) => s.kind === 'cli_action'),
    nonWarnActivitySteps,
    completedActivitySteps,
    hasRunningActivityStep,
    lastActivityAt: snap.latestActivityAt || studioStatus?.updatedAt || '',
    activityStartedAt: snap.earliestActivityAt || studioStatus?.startedAt || '',
    staleWarning: snap.latestStaleWarning,
    workingCount,
    onlineCount: onlineCount || roster.length,
    doneCount,
    totalCount: roster.length,
  }
}
