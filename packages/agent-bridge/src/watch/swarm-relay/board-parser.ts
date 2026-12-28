// Swarm roster & thread parsing plus protocol mappers for board posts and snapshots.
import type {
  PostAgentEventInput,
  SpecialistRoleProfile,
  UpdateStudioStatusRequest,
} from '@agentrouter-top/container-protocol'
import {
  formatHonestModelDisplayName,
  sanitizeHonestTaskName,
} from '../live-process-telemetry.ts'
import type { CollaborationMode } from '../types.ts'
import { formatSwarmAgentLabel, sanitizeSwarmPostText } from './post-sanitizer.ts'
import {
  MAX_ROSTER_MEMBERS,
  MAX_THREADS,
  type RawMembersJson,
  type RawPlanJson,
  type SwarmBoardPost,
  type SwarmBoardSnapshot,
  type SwarmRosterMember,
  type SwarmRosterMemberState,
  type SwarmThreadProgress,
} from './types.ts'

export function normalizeTimestampIso(raw: unknown, fallbackNowMs: number): string {
  if (typeof raw === 'string' && raw.trim()) {
    const trimmed = raw.trim()
    // Handle `2026-12-25 18:24:25` or full ISO string
    const normalized = /^\d{4}-\d{2}-\d{2}\s+\d{2}:\d{2}:\d{2}$/.test(trimmed)
      ? `${trimmed.replace(' ', 'T')}Z`
      : trimmed
    const parsed = Date.parse(normalized)
    if (Number.isFinite(parsed)) {
      return new Date(parsed).toISOString()
    }
  }
  return new Date(fallbackNowMs).toISOString()
}

export function parseSwarmRoster(
  membersJson: RawMembersJson | null,
  planJson: RawPlanJson | null,
  doneAgents: ReadonlySet<string>,
  specialists?: readonly Pick<SpecialistRoleProfile, 'id' | 'label'>[],
  memberLastPostAt?: ReadonlyMap<string, string>,
): SwarmRosterMember[] {
  const membersMap =
    membersJson?.members && typeof membersJson.members === 'object' ? membersJson.members : {}
  const plannedTasks = new Set(
    planJson?.tasks && typeof planJson.tasks === 'object'
      ? Object.keys(planJson.tasks).map((k) => k.toLowerCase())
      : [],
  )

  const roster: SwarmRosterMember[] = []
  for (const [name, entry] of Object.entries(membersMap)) {
    if (!name || !entry || typeof entry !== 'object') continue
    const lower = name.toLowerCase()
    if (lower === 'monitor') continue
    const isKilled =
      entry.killed === true ||
      String(entry.phase ?? '').toUpperCase() === 'KILLED' ||
      String(entry.desired_state ?? '').toUpperCase() === 'KILLED'
    const isInCurrentPlan = plannedTasks.has(lower) || lower === 'coordinator'
    if (isKilled && !isInCurrentPlan) continue

    let state: SwarmRosterMemberState = 'waiting'
    const phase = String(entry.phase ?? '').toUpperCase()
    const desired = String(entry.desired_state ?? '').toUpperCase()
    const wakeMode = String(entry.wake_mode ?? '').toLowerCase()

    if (doneAgents.has(lower) || (isKilled && isInCurrentPlan)) {
      state = 'done'
    } else if (phase === 'ERROR' || desired === 'ERROR' || phase === 'FAILED') {
      state = 'error'
    } else if (phase === 'STOPPED' || desired === 'STOPPED') {
      state = 'stopped'
    } else if (wakeMode === 'working') {
      state = 'working'
    } else {
      state = 'waiting'
    }

    const label = formatSwarmAgentLabel(name, specialists)
    const rawModel =
      entry.model_display_name ?? entry.modelDisplayName ?? entry.model ?? entry.model_id ?? null
    const model = formatHonestModelDisplayName(rawModel)
    const rawPostTime = memberLastPostAt?.get(lower) ?? entry.last_post_time ?? entry.updated_at
    const lastPostAt = rawPostTime ? normalizeTimestampIso(rawPostTime, Date.now()) : undefined
    roster.push({
      name,
      label,
      state,
      role: entry.role === 'coordinator' ? 'coordinator' : label,
      ...(model ? { model } : {}),
      ...(lastPostAt ? { lastPostAt } : {}),
    })
  }

  // Sort: working first, then waiting, then done, then stopped/error; coordinator first within same state
  const stateRank: Record<SwarmRosterMemberState, number> = {
    working: 0,
    waiting: 1,
    done: 2,
    error: 3,
    stopped: 4,
  }
  roster.sort((a, b) => {
    const diff = stateRank[a.state] - stateRank[b.state]
    if (diff !== 0) return diff
    if (a.name === 'coordinator') return -1
    if (b.name === 'coordinator') return 1
    return a.name.localeCompare(b.name)
  })

  return roster.slice(0, MAX_ROSTER_MEMBERS)
}

export function parseSwarmThreads(
  planJson: RawPlanJson | null,
  roster: readonly SwarmRosterMember[],
  doneAgents: ReadonlySet<string>,
  options: {
    secrets?: readonly string[]
    specialists?: readonly Pick<SpecialistRoleProfile, 'id' | 'label'>[]
  } = {},
): { goalTitle: string; goalLine?: string; threads: SwarmThreadProgress[] } {
  const rawGoalTitle = planJson?.goal?.title ?? ''
  const rawGoalLine = planJson?.goal?.line ?? ''
  const goalTitle =
    sanitizeSwarmPostText(rawGoalTitle, {
      maxChars: 80,
      secrets: options.secrets,
      specialists: options.specialists,
    }) || '专家团协同推进中'
  const goalLine = sanitizeSwarmPostText(rawGoalLine, {
    maxChars: 140,
    secrets: options.secrets,
    specialists: options.specialists,
  })

  const rosterStateByName = new Map(roster.map((m) => [m.name.toLowerCase(), m.state]))
  const rawThreads = Array.isArray(planJson?.threads) ? planJson!.threads : []
  const threads: SwarmThreadProgress[] = []

  for (let i = 0; i < rawThreads.length && threads.length < MAX_THREADS; i += 1) {
    const t = rawThreads[i]
    if (!t || typeof t !== 'object') continue
    const cleanTitle =
      sanitizeSwarmPostText(t.title ?? t.goal ?? '', {
        maxChars: 64,
        secrets: options.secrets,
        specialists: options.specialists,
      }) || `协同工作流 ${i + 1}`

    const tasks = Array.isArray(t.tasks)
      ? t.tasks.filter((x): x is string => typeof x === 'string' && x.trim().length > 0)
      : []

    let progress = 0
    let completedTasks = 0
    if (typeof t.progress === 'number' && Number.isFinite(t.progress)) {
      progress = Math.max(0, Math.min(100, Math.round(t.progress)))
      completedTasks = progress >= 100 ? tasks.length : 0
    } else if (tasks.length > 0) {
      let scoreSum = 0
      for (const taskName of tasks) {
        const key = taskName.trim().toLowerCase()
        const st = rosterStateByName.get(key)
        if (doneAgents.has(key) || st === 'done') {
          scoreSum += 100
          completedTasks += 1
        } else if (st === 'working') {
          scoreSum += 55
        } else if (st === 'waiting') {
          scoreSum += 25
        }
      }
      progress = Math.max(0, Math.min(100, Math.round(scoreSum / tasks.length)))
    }

    threads.push({
      id: typeof t.id === 'string' && t.id.trim() ? t.id.trim().slice(0, 64) : `thread_${i + 1}`,
      title: cleanTitle,
      progress,
      ...(tasks.length > 0 ? { completedTasks, totalTasks: tasks.length } : {}),
    })
  }

  return {
    goalTitle,
    ...(goalLine ? { goalLine } : {}),
    threads,
  }
}

/**
 * Map a structured `SwarmBoardPost` into a 100% protocol-compliant `PostAgentEventInput`
 * accepted by `POST /api/bridge/v1/projects/:id/events`.
 */
export function mapSwarmPostToAgentEvent(
  post: SwarmBoardPost,
  ctx: {
    swarmId: string
    collaborationMode: CollaborationMode
    goalTitle?: string
  },
): PostAgentEventInput {
  const safeSwarm = ctx.swarmId.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 48) || 'live'
  const waveId = `swarm_${safeSwarm}`
  const dispatchId = `swarm_post_${post.seq}`
  const idempotencyKey = `swarm:post:${safeSwarm}:${post.seq}`
  const actor = {
    name: post.fromLabel.slice(0, 120),
    agentRole: post.fromAgent.slice(0, 64),
    agentLabel: post.fromLabel.slice(0, 120),
    waveId,
    dispatchId,
  }
  const safeGoalSection = ctx.goalTitle ? ctx.goalTitle.slice(0, 250) : undefined

  if (post.tag === 'handoff' && post.toAgents.length > 0) {
    return {
      idempotencyKey,
      actor,
      payload: {
        kind: 'agent_handoff',
        fromRole: post.fromAgent.slice(0, 64),
        fromLabel: post.fromLabel.slice(0, 120),
        toRole: post.toAgents[0]!.slice(0, 64),
        toLabel: (post.toLabels[0] ?? post.toAgents[0]!).slice(0, 120),
        waveId,
        dispatchId,
        reason: post.summary.slice(0, 2000),
        ...(safeGoalSection ? { targetSection: safeGoalSection } : {}),
        lane: 'worker',
      },
    }
  }

  if (post.tag === 'challenge' || post.tag === 'fix' || post.tag === 'verified') {
    const targetRole = (post.toAgents[0] ?? 'team').slice(0, 64)
    const targetLabel = (post.toLabels[0] ?? '协作团队').slice(0, 120)
    const outcome =
      post.tag === 'challenge'
        ? 'rejected'
        : post.tag === 'verified'
          ? 'verified'
          : 'resolved'
    return {
      idempotencyKey,
      actor,
      payload: {
        kind: 'agent_challenge',
        challengerRole: post.fromAgent.slice(0, 64),
        challengerLabel: post.fromLabel.slice(0, 120),
        targetRole,
        targetLabel,
        outcome,
        severity: post.tag === 'challenge' ? 'major' : 'minor',
        waveId,
        dispatchId,
        ...(safeGoalSection ? { targetSection: safeGoalSection } : {}),
        issueSummary: post.summary.slice(0, 2000),
        round: 1,
        lane: 'worker',
      },
    }
  }

  const targetMentionText =
    post.toLabels.length > 0
      ? `@${post.toLabels.slice(0, 3).join(' @')}`.slice(0, 250)
      : safeGoalSection
  return {
    idempotencyKey,
    actor,
    payload: {
      kind: 'team_activity',
      agentRole: post.fromAgent.slice(0, 64),
      agentLabel: post.fromLabel.slice(0, 120),
      status: post.tag === 'done' ? 'done' : 'working',
      waveId,
      dispatchId,
      taskType: ctx.collaborationMode === 'swarm' ? 'swarm_board_post' : 'teamwork_milestone',
      ...(targetMentionText ? { targetSection: targetMentionText } : {}),
      summary: post.summary.slice(0, 2000),
      ...(post.tag === 'done' ? { progress: 100 } : {}),
      lane: 'worker',
    },
  }
}

/**
 * Map a `SwarmBoardSnapshot` into a protocol-compliant `UpdateStudioStatusRequest`
 * so existing SSE `studio_status` frames carry live roster & goal/wave progress.
 */
export function mapSwarmSnapshotToStudioStatus(
  snapshot: SwarmBoardSnapshot,
): UpdateStudioStatusRequest {
  const safeSwarm = snapshot.swarmId.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 48) || 'live'
  const waveId = `swarm_${safeSwarm}`
  const anyWorking = snapshot.rosterSnapshot.some((m) => m.state === 'working')
  const totalJobs = Math.max(
    snapshot.livePayload?.overview.totalMilestones ?? 0,
    snapshot.rosterSnapshot.filter((m) => m.name !== 'coordinator').length,
    snapshot.threadsSnapshot.length,
    1,
  )
  const completedJobs = Math.min(
    totalJobs,
    snapshot.livePayload?.overview.doneMilestones ??
      snapshot.rosterSnapshot.filter((m) => m.name !== 'coordinator' && m.state === 'done').length,
  )

  const specialists = snapshot.rosterSnapshot.map((member) => {
    const modelStr = member.model ?? ''
    const actionVerb =
      member.state === 'working'
        ? '协同推进中…'
        : member.state === 'done'
          ? '已完成'
          : member.state === 'waiting'
            ? '等待回执中…'
            : member.role.slice(0, 48)
    return {
      role: member.name.slice(0, 64),
      label: sanitizeHonestTaskName(member.label, member.name, { maxChars: 120 }),
      state:
        member.state === 'working'
          ? ('working' as const)
          : member.state === 'done'
            ? ('done' as const)
            : member.state === 'waiting'
              ? ('queued' as const)
              : member.state === 'error'
                ? ('error' as const)
                : ('idle' as const),
      dispatchId: (member.lastPostAt ?? snapshot.updatedAt).slice(0, 128),
      waveId,
      taskType:
        snapshot.mode === 'swarm' && member.name === 'coordinator'
          ? `swarm|${snapshot.postCount ?? snapshot.latestPostSeq ?? 0}`.slice(0, 64)
          : `${snapshot.mode}|${modelStr}`.slice(0, 64),
      summary: actionVerb.slice(0, 200),
      updatedAt: snapshot.updatedAt,
    }
  })

  return {
    state: anyWorking ? 'running' : 'idle',
    taskType: snapshot.mode,
    summary: snapshot.goalTitle.slice(0, 400),
    activeWave: {
      waveId,
      phase: anyWorking ? 'executing' : completedJobs >= totalJobs ? 'completed' : 'executing',
      summary: snapshot.goalTitle.slice(0, 400),
      updatedAt: snapshot.updatedAt,
      totalJobs,
      completedJobs,
      rejectedCount: 0,
    },
    specialists,
  }
}
