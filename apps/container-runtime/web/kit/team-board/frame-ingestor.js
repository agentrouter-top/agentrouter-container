// Protocol frame & studioStatus ingestor powering `deriveTeamBoardModel`.

import { INTERNAL_TELEMETRY_TASK_TYPES } from '../elements/cli-activity/sanitize-and-format.js'
import { decodeCliActivity } from '../elements/cli-activity-stream.js'
import { MAX_SUMMARY_CHARS } from './constants-and-labels.js'
import {
  normalizeDirectBoardPost,
  normalizeRosterList,
  normalizeRosterState,
  normalizeThreadsList,
  parseMentionsFromTargetSection,
  resolveFriendlyLabel,
  sanitizeTeamBoardText,
} from './sanitizer.js'

export function createBoardFrameIngestor({ labelMap, collaborationMode = null }) {
  const postsByKey = new Map()
  const rosterByKey = new Map()
  const activityStepsByKey = new Map()
  let latestThreads = []
  let goalTitle = ''
  let goalLine = ''
  let detectedMode = collaborationMode === 'swarm' ? 'swarm' : null
  let latestSnapshotActive = null
  let latestActivityAt = ''
  let earliestActivityAt = ''
  let latestStaleWarning = false
  let fallbackSeq = 0

  const touchActivityTs = (iso) => {
    if (!iso) return
    const ms = Date.parse(String(iso))
    if (!Number.isFinite(ms)) return
    const norm = new Date(ms).toISOString()
    if (!earliestActivityAt || ms < Date.parse(earliestActivityAt)) {
      earliestActivityAt = norm
    }
    if (!latestActivityAt || ms >= Date.parse(latestActivityAt)) {
      latestActivityAt = norm
    }
  }

  const upsertActivityStep = (step) => {
    if (!step || !step.stepKey || !step.label) return
    const existing = activityStepsByKey.get(step.stepKey)
    const merged = {
      ...step,
      stepKey: step.stepKey,
      label: sanitizeTeamBoardText(step.label, 120) || '正在推进专项处理步骤…',
      status: step.status || 'running',
      startedAt: existing?.startedAt || step.startedAt || '',
      completedAt: step.completedAt || existing?.completedAt || '',
      durationMs:
        typeof step.durationMs === 'number' && Number.isFinite(step.durationMs)
          ? Math.max(0, Math.round(step.durationMs))
          : existing?.durationMs ?? null,
      lastActivityAt: step.lastActivityAt || existing?.lastActivityAt || '',
      staleWarning: Boolean(step.staleWarning),
    }
    activityStepsByKey.set(step.stepKey, merged)
    touchActivityTs(merged.startedAt)
    touchActivityTs(merged.lastActivityAt || merged.completedAt || merged.startedAt)
    latestStaleWarning = Boolean(merged.staleWarning || merged.status === 'warn')
  }

  const upsertRoster = (list) => {
    for (const member of list) {
      rosterByKey.set(member.name.toLowerCase(), member)
    }
  }

  const upsertPost = (post) => {
    if (!post) return
    const key = post.id || `seq_${post.seq}`
    postsByKey.set(key, post)
    if (post.rosterSnapshot && post.rosterSnapshot.length > 0) {
      upsertRoster(post.rosterSnapshot)
    }
    if (post.threadsSnapshot && post.threadsSnapshot.length > 0) {
      latestThreads = post.threadsSnapshot
    }
  }

  const ingestFrame = (rawFrame) => {
    if (!rawFrame || typeof rawFrame !== 'object') return
    const payload =
      rawFrame.payload && typeof rawFrame.payload === 'object' ? rawFrame.payload : rawFrame
    const kind = String(payload.kind || '')
    if (!kind) return

    fallbackSeq += 1
    const seq = Number.isFinite(Number(rawFrame.seq)) ? Number(rawFrame.seq) : fallbackSeq
    const createdAt = String(rawFrame.createdAt || payload.timestamp || payload.updatedAt || '')

    const cli = decodeCliActivity(rawFrame)
    if (cli) {
      const status = cli.status === 'thinking' ? 'running' : cli.status
      upsertActivityStep({
        ...cli,
        status,
        completedAt: status === 'running' ? '' : cli.updatedAt,
        lastActivityAt: cli.updatedAt,
      })
      return
    }

    if (kind === 'tool_activity') {
      if (payload.collaborationMode === 'swarm' || rawFrame.collaborationMode === 'swarm') {
        detectedMode = 'swarm'
      }
      const rawStep = payload.step && typeof payload.step === 'object' ? payload.step : payload
      const stepKey = String(rawStep.stepKey || rawFrame.id || `act_${seq}`)
      const label = sanitizeTeamBoardText(rawStep.label || rawStep.summary || '', 120)
      if (!label) return
      const status =
        rawStep.status === 'done'
          ? 'done'
          : rawStep.status === 'warn'
            ? 'warn'
            : 'running'
      upsertActivityStep({
        stepKey,
        label,
        status,
        startedAt: String(rawStep.startedAt || createdAt),
        completedAt: status === 'done' ? String(rawStep.completedAt || createdAt) : '',
        durationMs: rawStep.durationMs,
        lastActivityAt: String(payload.lastActivityAt || rawStep.lastActivityAt || createdAt),
        staleWarning: Boolean(payload.staleWarning || rawStep.staleWarning || status === 'warn'),
      })
      return
    }

    if (kind === 'swarm_board_post') {
      if (payload.collaborationMode === 'swarm' || rawFrame.collaborationMode === 'swarm') {
        detectedMode = 'swarm'
      } else if (!detectedMode && payload.collaborationMode === 'teamwork') {
        detectedMode = 'teamwork'
      }
      const postObj = payload.post && typeof payload.post === 'object' ? payload.post : payload
      const normalized = normalizeDirectBoardPost(
        postObj,
        {
          id: rawFrame.id || `swarm_post_${payload.swarmId || 's'}_${postObj.seq ?? seq}`,
          seq: postObj.seq ?? seq,
          swarmId: payload.swarmId || rawFrame.swarmId,
          createdAt,
        },
        labelMap,
      )
      if (normalized) upsertPost(normalized)
      return
    }

    if (kind === 'swarm_board_snapshot') {
      const snap = payload.snapshot && typeof payload.snapshot === 'object' ? payload.snapshot : payload
      if (snap.mode === 'swarm' || payload.collaborationMode === 'swarm') {
        detectedMode = 'swarm'
      } else if (!detectedMode && (snap.mode === 'teamwork' || payload.collaborationMode === 'teamwork')) {
        detectedMode = 'teamwork'
      }
      const cleanGoal = sanitizeTeamBoardText(snap.goalTitle, 80)
      if (cleanGoal) goalTitle = cleanGoal
      const cleanLine = sanitizeTeamBoardText(snap.goalLine, 140)
      if (cleanLine) goalLine = cleanLine
      const nextRoster = normalizeRosterList(snap.rosterSnapshot, labelMap)
      if (nextRoster.length > 0) {
        rosterByKey.clear()
        upsertRoster(nextRoster)
        latestSnapshotActive = nextRoster.some((m) => m.state === 'working')
      }
      const nextThreads = normalizeThreadsList(snap.threadsSnapshot)
      if (nextThreads.length > 0) {
        latestThreads = nextThreads
      }
      return
    }

    if (kind === 'agent_handoff') {
      if (String(payload.waveId || '').startsWith('swarm_')) detectedMode = 'swarm'
      const fromAgent = String(payload.fromRole || 'coordinator')
      const fromLabel = resolveFriendlyLabel(fromAgent, payload.fromLabel, labelMap)
      const toAgent = String(payload.toRole || 'team')
      const toLabel = resolveFriendlyLabel(toAgent, payload.toLabel, labelMap)
      const summary = sanitizeTeamBoardText(payload.reason, MAX_SUMMARY_CHARS)
      if (!summary) return
      if (!goalTitle && payload.targetSection) {
        goalTitle = sanitizeTeamBoardText(payload.targetSection, 80)
      }
      upsertPost({
        id: rawFrame.id || `evt_${seq}`,
        seq,
        fromAgent,
        fromLabel,
        toAgents: [toAgent],
        toLabels: [toLabel],
        tag: 'handoff',
        summary,
        timestamp: createdAt,
        rosterSnapshot: [],
        threadsSnapshot: [],
      })
      return
    }

    if (kind === 'agent_challenge') {
      if (String(payload.waveId || '').startsWith('swarm_')) detectedMode = 'swarm'
      const fromAgent = String(payload.challengerRole || 'reviewer')
      const fromLabel = resolveFriendlyLabel(fromAgent, payload.challengerLabel, labelMap)
      const toAgent = String(payload.targetRole || 'team')
      const toLabel = resolveFriendlyLabel(toAgent, payload.targetLabel, labelMap)
      const outcome = String(payload.outcome || '')
      const tag =
        outcome === 'verified'
          ? 'verified'
          : outcome === 'resolved'
            ? 'fix'
            : 'challenge'
      const summary = sanitizeTeamBoardText(
        payload.issueSummary || payload.rewriteInstruction,
        MAX_SUMMARY_CHARS,
      )
      if (!summary) return
      upsertPost({
        id: rawFrame.id || `evt_${seq}`,
        seq,
        fromAgent,
        fromLabel,
        toAgents: [toAgent],
        toLabels: [toLabel],
        tag,
        summary,
        timestamp: createdAt,
        rosterSnapshot: [],
        threadsSnapshot: [],
      })
      if (!rosterByKey.has(toAgent.toLowerCase())) {
        rosterByKey.set(toAgent.toLowerCase(), {
          name: toAgent,
          label: toLabel,
          state: tag === 'verified' || tag === 'fix' ? 'done' : 'working',
          role: toLabel,
        })
      }
      return
    }

    if (kind === 'team_activity') {
      if (payload.taskType === 'tool_activity') {
        const rawSummary = sanitizeTeamBoardText(payload.summary, 160)
        if (!rawSummary) return
        const isWarn = payload.targetSection === 'stale_warning' || rawSummary.includes('响应偏慢')
        const durMatch = rawSummary.match(/\s*✓\s*完成\s*·\s*(\d+(?:\.\d+)?)s\s*$/)
        const durationMs = durMatch ? Math.round(Number(durMatch[1]) * 1000) : null
        const cleanLabel = durMatch ? rawSummary.slice(0, durMatch.index).trim() : rawSummary
        const status = isWarn ? 'warn' : payload.status === 'done' ? 'done' : 'running'
        upsertActivityStep({
          stepKey: isWarn ? 'stale_warning' : String(payload.dispatchId || rawFrame.id || `ta_${seq}`),
          label: cleanLabel || rawSummary,
          status,
          startedAt: createdAt,
          completedAt: status === 'done' ? createdAt : '',
          durationMs,
          lastActivityAt: createdAt,
          staleWarning: isWarn,
        })
        return
      }
      if (INTERNAL_TELEMETRY_TASK_TYPES.has(payload.taskType)) return
      if (
        payload.taskType === 'swarm_board_post' ||
        String(payload.waveId || '').startsWith('swarm_')
      ) {
        detectedMode = 'swarm'
      }
      const fromAgent = String(payload.agentRole || 'worker')
      const fromLabel = resolveFriendlyLabel(fromAgent, payload.agentLabel, labelMap)
      const status = String(payload.status || 'working').toLowerCase()
      const tag =
        status === 'done'
          ? 'done'
          : status === 'rejected'
            ? 'challenge'
            : status === 'revising'
              ? 'fix'
              : 'update'
      const summary = sanitizeTeamBoardText(payload.summary, MAX_SUMMARY_CHARS)
      if (!summary) return
      const toLabels = parseMentionsFromTargetSection(payload.targetSection)
      upsertPost({
        id: rawFrame.id || `evt_${seq}`,
        seq,
        fromAgent,
        fromLabel,
        toAgents: toLabels,
        toLabels,
        tag,
        summary,
        timestamp: createdAt,
        rosterSnapshot: [],
        threadsSnapshot: [],
      })
      rosterByKey.set(fromAgent.toLowerCase(), {
        name: fromAgent,
        label: fromLabel,
        state: normalizeRosterState(status),
        role: fromLabel,
      })
      return
    }

    if (kind === 'subagent_tree' && Array.isArray(payload.nodes)) {
      for (const node of payload.nodes) {
        if (!node || typeof node !== 'object') continue
        const role = String(node.role || node.conversationId || '').trim()
        if (!role) continue
        const key = role.toLowerCase()
        if (!rosterByKey.has(key)) {
          const label = resolveFriendlyLabel(role, null, labelMap)
          rosterByKey.set(key, {
            name: role,
            label,
            state: normalizeRosterState(node.status),
            role: label,
          })
        }
      }
    }
  }

  return {
    ingestFrame,
    upsertPost,
    getSnapshot: () => ({
      postsByKey,
      rosterByKey,
      activityStepsByKey,
      latestThreads,
      goalTitle,
      goalLine,
      detectedMode,
      latestSnapshotActive,
      latestActivityAt,
      earliestActivityAt,
      latestStaleWarning,
    }),
  }
}
