// Reusable, Recipe-Agnostic Live Team Post Board + Minimal Single-Line Breathing Ticker Kit.
// Framework-free, zero vertical hardcoding, zero hardcoded plan names, strictly
// createElement / createElementNS / textContent ONLY (ZERO raw HTML string sinks).
//
// Consumes BOTH:
//   1. Structured `swarm_board_post` / `swarm_board_snapshot` team events
//   2. Protocol-native `agent_handoff`, `agent_challenge`, `team_activity`, `subagent_tree`,
//      and `studio_status` SSE frames
//
// Exports:
//   - deriveTeamBoardModel
//   - renderTeamBoardTicker
//   - renderTeamBoardDrawer
//   - renderLiveActivityTrace (re-exported from ./elements/activity-trace.js)
//   - renderCollaborationModePill
//   - createTeamBoardKit
//   - sanitizeTeamBoardText

import { decodeCliActivity, sanitizeActivityText } from './elements/cli-activity-stream.js'
import * as DefaultCommerceKit from './commerce-kit.js'
import {
  createV5SwarmHybridBoard,
  deriveHybridSwarmModel,
  extractDocReferences,
  mountV5SwarmHybridBoard,
  renderV5SwarmHybridBoard,
  tokenizeSwarmText,
} from '../features/v5-swarm/index.js'
import {
  tickLiveActivityElapsed,
  DEFAULT_STALE_WARN_MS,
  formatActivityDuration,
  normalizeActivityTraceInput,
  renderLiveActivityTrace,
} from './elements/activity-trace.js'

export {
  DEFAULT_STALE_WARN_MS,
  createV5SwarmHybridBoard,
  deriveHybridSwarmModel,
  extractDocReferences,
  formatActivityDuration,
  mountV5SwarmHybridBoard,
  normalizeActivityTraceInput,
  renderLiveActivityTrace,
  renderV5SwarmHybridBoard,
  tokenizeSwarmText,
}

const MAX_BOARD_POSTS = 80
const MAX_ACTIVITY_STEPS = 24
const MAX_TICKER_PREVIEW_CHARS = 54
const MAX_SUMMARY_CHARS = 320

export const TEAM_BOARD_TAG_META = Object.freeze({
  handoff: Object.freeze({ label: '交接', tone: 'handoff' }),
  challenge: Object.freeze({ label: '挑刺打回', tone: 'challenge' }),
  fix: Object.freeze({ label: '已修复', tone: 'fix' }),
  verified: Object.freeze({ label: '验收通过', tone: 'verified' }),
  done: Object.freeze({ label: '已完工', tone: 'done' }),
  update: Object.freeze({ label: '进展同步', tone: 'update' }),
})

export const TEAM_BOARD_ROSTER_STATE_META = Object.freeze({
  working: Object.freeze({ label: '干活中', className: 'is-working' }),
  waiting: Object.freeze({ label: '待命', className: 'is-waiting' }),
  done: Object.freeze({ label: '已完工', className: 'is-done' }),
  error: Object.freeze({ label: '需留意', className: 'is-error' }),
  stopped: Object.freeze({ label: '已暂停', className: 'is-stopped' }),
})

const GENERIC_ROLE_LABELS = Object.freeze({
  coordinator: '项目总控',
  all: '全体专才',
  team: '协作团队',
  analyst: '需求分析专员',
  drafter: '主笔专员',
  writer: '主笔撰稿',
  reviewer: '合规复核官',
  verifier: '质量验收官',
  compliance_qa: '质量核验专员',
  tech_writer: '主笔专员',
  bid_analyst: '需求分析专员',
  delivery_lead: '交付负责人',
  assembler: '交付负责人',
})

function makeEl(tag, className, text) {
  const el = document.createElement(tag)
  if (className) el.className = className
  if (text !== undefined && text !== null) el.textContent = String(text)
  return el
}

function makeSvgIcon(pathD, className = 'tb-icon', viewBox = '0 0 20 20') {
  const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
  svg.setAttribute('viewBox', viewBox)
  svg.setAttribute('aria-hidden', 'true')
  if (className) svg.setAttribute('class', className)
  const path = document.createElementNS('http://www.w3.org/2000/svg', 'path')
  path.setAttribute('d', pathD)
  path.setAttribute('fill', 'none')
  path.setAttribute('stroke', 'currentColor')
  path.setAttribute('stroke-width', '1.65')
  path.setAttribute('stroke-linecap', 'round')
  path.setAttribute('stroke-linejoin', 'round')
  svg.appendChild(path)
  return svg
}

function truncateChars(text, maxChars) {
  const chars = Array.from(String(text || ''))
  if (chars.length <= maxChars) return chars.join('')
  return `${chars.slice(0, Math.max(4, maxChars - 1)).join('').trimEnd()}…`
}

export function sanitizeTeamBoardText(raw, maxChars = MAX_SUMMARY_CHARS) {
  const text = sanitizeActivityText(raw)
  if (!text) return ''
  return truncateChars(text, maxChars)
}

function formatBoardTime(isoOrStr) {
  if (!isoOrStr) return ''
  const ms = Date.parse(String(isoOrStr))
  if (!Number.isFinite(ms)) return ''
  const d = new Date(ms)
  const hh = String(d.getHours()).padStart(2, '0')
  const mm = String(d.getMinutes()).padStart(2, '0')
  const ss = String(d.getSeconds()).padStart(2, '0')
  return `${hh}:${mm}:${ss}`
}

function buildSpecialistLabelMap(definition) {
  const map = new Map(Object.entries(GENERIC_ROLE_LABELS))
  const list = Array.isArray(definition?.agentProfile?.specialists)
    ? definition.agentProfile.specialists
    : []
  for (const spec of list) {
    if (spec?.id && spec?.label) {
      map.set(String(spec.id).toLowerCase(), String(spec.label))
    }
  }
  return map
}

function resolveFriendlyLabel(name, explicitLabel, labelMap) {
  if (explicitLabel && String(explicitLabel).trim()) {
    return sanitizeTeamBoardText(explicitLabel, 28) || '协作专员'
  }
  const clean = String(name || '')
    .replace(/^@+/, '')
    .trim()
  if (!clean) return '协作专员'
  const mapped = labelMap.get(clean.toLowerCase())
  if (mapped) return mapped
  return sanitizeTeamBoardText(clean, 28) || '协作专员'
}

function normalizeRosterState(rawState) {
  const s = String(rawState || '').toLowerCase()
  if (s === 'working' || s === 'running' || s === 'reviewing' || s === 'revising' || s === 'active') {
    return 'working'
  }
  if (s === 'done' || s === 'completed' || s === 'verified') return 'done'
  if (s === 'error' || s === 'failed' || s === 'rejected') return 'error'
  if (s === 'stopped' || s === 'offline') return 'stopped'
  return 'waiting'
}

function normalizeTag(rawTag) {
  const t = String(rawTag || '').toLowerCase()
  if (t in TEAM_BOARD_TAG_META) return t
  return 'update'
}

function normalizeRosterList(rawList, labelMap) {
  if (!Array.isArray(rawList)) return []
  const seen = new Set()
  const out = []
  for (const item of rawList) {
    if (!item || typeof item !== 'object') continue
    const name = String(item.name || item.role || item.id || '').trim()
    if (!name) continue
    const key = name.toLowerCase()
    if (key === 'monitor' || seen.has(key)) continue
    seen.add(key)
    out.push({
      name,
      label: resolveFriendlyLabel(name, item.label, labelMap),
      state: normalizeRosterState(item.state || item.status),
      role: sanitizeTeamBoardText(item.role || item.label || name, 32) || '协作专员',
    })
  }
  return out
}

function normalizeThreadsList(rawList) {
  if (!Array.isArray(rawList)) return []
  const out = []
  for (let i = 0; i < rawList.length; i += 1) {
    const item = rawList[i]
    if (!item || typeof item !== 'object') continue
    const title = sanitizeTeamBoardText(item.title || item.label || '', 60)
    if (!title) continue
    const rawProgress = Number(item.progress)
    const progress = Number.isFinite(rawProgress)
      ? Math.max(0, Math.min(100, Math.round(rawProgress)))
      : 0
    out.push({
      id: String(item.id || `thread_${i + 1}`),
      title,
      progress,
      completedTasks: Number.isFinite(Number(item.completedTasks))
        ? Math.max(0, Number(item.completedTasks))
        : undefined,
      totalTasks: Number.isFinite(Number(item.totalTasks))
        ? Math.max(0, Number(item.totalTasks))
        : undefined,
    })
  }
  return out
}

function parseMentionsFromTargetSection(targetSection) {
  if (!targetSection || typeof targetSection !== 'string') return []
  const out = []
  const seen = new Set()
  const re = /@([^\s@，,。；;：:]+)/g
  let m
  while ((m = re.exec(targetSection)) !== null) {
    const val = sanitizeTeamBoardText(m[1], 28)
    if (!val || seen.has(val)) continue
    seen.add(val)
    out.push(val)
  }
  return out
}

function normalizeDirectBoardPost(rawPost, envelope, labelMap) {
  if (!rawPost || typeof rawPost !== 'object') return null
  const fromAgent = String(rawPost.fromAgent || rawPost.agent || 'agent').trim()
  const fromLabel = resolveFriendlyLabel(fromAgent, rawPost.fromLabel, labelMap)
  const rawToAgents = Array.isArray(rawPost.toAgents) ? rawPost.toAgents : []
  const rawToLabels = Array.isArray(rawPost.toLabels) ? rawPost.toLabels : []
  const toAgents = rawToAgents.map((a) => String(a || '').trim()).filter(Boolean)
  const toLabels =
    rawToLabels.length > 0
      ? rawToLabels.map((l, idx) => resolveFriendlyLabel(toAgents[idx] || l, l, labelMap))
      : toAgents.map((a) => resolveFriendlyLabel(a, null, labelMap))
  const tag = normalizeTag(rawPost.tag)
  const summary = sanitizeTeamBoardText(rawPost.summary, MAX_SUMMARY_CHARS)
  if (!summary) return null

  const seq = Number.isFinite(Number(rawPost.seq))
    ? Number(rawPost.seq)
    : Number.isFinite(Number(envelope?.seq))
      ? Number(envelope.seq)
      : 0
  const id = String(
    rawPost.id ||
      envelope?.id ||
      `post_${envelope?.swarmId || 'board'}_${seq || Date.now()}`,
  )
  return {
    id,
    seq,
    fromAgent,
    fromLabel,
    toAgents,
    toLabels,
    tag,
    summary,
    timestamp: String(rawPost.timestamp || envelope?.createdAt || ''),
    rosterSnapshot: normalizeRosterList(rawPost.rosterSnapshot, labelMap),
    threadsSnapshot: normalizeThreadsList(rawPost.threadsSnapshot),
  }
}

/**
 * Pure headless selector unifying `swarm_board_post`, `swarm_board_snapshot`, protocol-native
 * `agent_handoff` / `agent_challenge` / `team_activity` / `subagent_tree` events, and `studioStatus`.
 */
export function deriveTeamBoardModel({
  events = [],
  studioStatus = null,
  boardPosts = [],
  boardSnapshot = null,
  definition = null,
  collaborationMode = null,
} = {}) {
  const labelMap = buildSpecialistLabelMap(definition)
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
    if (merged.staleWarning || merged.status === 'warn') {
      latestStaleWarning = true
    } else {
      latestStaleWarning = false
    }
  }

  const upsertRoster = (list) => {
    for (const member of list) {
      const key = member.name.toLowerCase()
      rosterByKey.set(key, member)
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
        ...cli, status,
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

  for (const evt of Array.isArray(events) ? events : []) {
    ingestFrame(evt)
  }
  for (const post of Array.isArray(boardPosts) ? boardPosts : []) {
    if (post?.kind === 'swarm_board_post' || post?.kind === 'swarm_board_snapshot') {
      ingestFrame(post)
    } else {
      const normalized = normalizeDirectBoardPost(post, null, labelMap)
      if (normalized) upsertPost(normalized)
    }
  }
  if (boardSnapshot && typeof boardSnapshot === 'object') {
    ingestFrame(
      boardSnapshot.kind === 'swarm_board_snapshot'
        ? boardSnapshot
        : { kind: 'swarm_board_snapshot', snapshot: boardSnapshot },
    )
  }

  // Merge authoritative live studioStatus (roster + goal + active wave progress)
  if (studioStatus && typeof studioStatus === 'object') {
    if (
      studioStatus.taskType === 'swarm' ||
      String(studioStatus.activeWave?.waveId || '').startsWith('swarm_')
    ) {
      detectedMode = 'swarm'
    }
    const studioGoal = sanitizeTeamBoardText(
      studioStatus.activeWave?.summary || studioStatus.summary || '',
      80,
    )
    if (studioGoal && !goalTitle) {
      goalTitle = studioGoal
    }
    if (Array.isArray(studioStatus.specialists) && studioStatus.specialists.length > 0) {
      const fromStudio = normalizeRosterList(studioStatus.specialists, labelMap)
      for (const member of fromStudio) {
        rosterByKey.set(member.name.toLowerCase(), member)
      }
    }
    if (
      latestThreads.length === 0 &&
      studioStatus.activeWave &&
      Number(studioStatus.activeWave.totalJobs) > 0
    ) {
      const total = Math.max(1, Number(studioStatus.activeWave.totalJobs))
      const done = Math.max(0, Math.min(total, Number(studioStatus.activeWave.completedJobs || 0)))
      const progress = Math.round((done / total) * 100)
      latestThreads = [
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

  const posts = Array.from(postsByKey.values())
    .sort((a, b) => a.seq - b.seq)
    .slice(-MAX_BOARD_POSTS)

  const stateRank = { working: 0, waiting: 1, done: 2, error: 3, stopped: 4 }
  const roster = Array.from(rosterByKey.values()).sort((a, b) => {
    const diff = (stateRank[a.state] ?? 5) - (stateRank[b.state] ?? 5)
    if (diff !== 0) return diff
    return a.label.localeCompare(b.label)
  })

  const activitySteps = Array.from(activityStepsByKey.values()).slice(-MAX_ACTIVITY_STEPS)
  const nonWarnActivitySteps = activitySteps.filter((s) => s.status !== 'warn')
  const hasRunningActivityStep = nonWarnActivitySteps.some((s) => s.status === 'running')
  const completedActivitySteps = nonWarnActivitySteps.filter((s) => s.status === 'done')

  const workingCount = roster.filter((m) => m.state === 'working').length
  const onlineCount = roster.filter((m) => m.state === 'working' || m.state === 'waiting').length
  const doneCount = roster.filter((m) => m.state === 'done').length
  const mode = detectedMode || (collaborationMode === 'swarm' ? 'swarm' : 'teamwork')
  const active =
    studioStatus?.state === 'running' ||
    latestSnapshotActive === true ||
    workingCount > 0 ||
    hasRunningActivityStep

  const latestPost = posts.length > 0 ? posts[posts.length - 1] : null
  const hasActivity = Boolean(active || posts.length > 0)

  return {
    mode,
    active,
    hasActivity,
    isVisible: hasActivity && (posts.length > 0 || roster.length > 0),
    goalTitle: goalTitle || (mode === 'swarm' ? '专家团实时协同作战' : '团队实时协同进展'),
    goalLine,
    roster,
    threads: latestThreads,
    posts,
    latestPost,
    activitySteps,
    cliThoughts: activitySteps.filter((s) => s.kind === 'cli_thought')
      .map((s) => ({ ...s, status: s.status === 'running' ? 'thinking' : s.status })),
    cliActions: activitySteps.filter((s) => s.kind === 'cli_action'),
    nonWarnActivitySteps,
    completedActivitySteps,
    hasRunningActivityStep,
    lastActivityAt: latestActivityAt || studioStatus?.updatedAt || '',
    activityStartedAt: earliestActivityAt || studioStatus?.startedAt || '',
    staleWarning: latestStaleWarning,
    workingCount,
    onlineCount: onlineCount || roster.length,
    doneCount,
    totalCount: roster.length,
  }
}

function buildTickerPreviewText(model) {
  if (model.latestPost) {
    const p = model.latestPost
    const toPart = p.toLabels.length > 0 ? ` → @${p.toLabels[0]}` : ''
    const raw = `${p.fromLabel}${toPart}：${p.summary}`
    return truncateChars(raw, MAX_TICKER_PREVIEW_CHARS)
  }
  if (model.nonWarnActivitySteps && model.nonWarnActivitySteps.length > 0) {
    const latestAct = model.nonWarnActivitySteps[model.nonWarnActivitySteps.length - 1]
    if (latestAct?.label) {
      return truncateChars(latestAct.label, MAX_TICKER_PREVIEW_CHARS)
    }
  }
  return truncateChars(model.goalTitle, MAX_TICKER_PREVIEW_CHARS)
}

/**
 * Render Minimal Single-Line Breathing Ticker (`#team-board-ticker`).
 * Completely hidden when idle with no active posts so the editorial UI stays spotless!
 */
export function renderTeamBoardTicker(
  containerEl,
  model,
  { isDrawerOpen = false, onToggleDrawer } = {},
) {
  if (!containerEl) return false
  if (!model || !model.isVisible) {
    containerEl.classList.add('hidden')
    containerEl.replaceChildren()
    return false
  }

  containerEl.classList.remove('hidden')
  containerEl.replaceChildren()

  const pill = makeEl(
    'button',
    `tb-ticker-pill${model.active ? ' is-active' : ' is-settled'}${
      model.mode === 'swarm' ? ' is-swarm' : ' is-teamwork'
    }${isDrawerOpen ? ' is-open' : ''}`,
  )
  pill.type = 'button'
  pill.id = 'btn-team-board-ticker'
  pill.setAttribute('aria-expanded', String(Boolean(isDrawerOpen)))
  pill.setAttribute('aria-controls', 'team-board-drawer')
  pill.title = isDrawerOpen ? '收起实时协同看板' : '展开实时协同看板，查看专才之间的完整交流动态'

  const dot = makeEl('span', `tb-pulse-dot${model.active ? ' is-pulsing' : ' is-done'}`)
  dot.setAttribute('aria-hidden', 'true')

  const statusHead =
    model.mode === 'swarm'
      ? model.active
        ? '专家团作战中'
        : '专家团已同步'
      : model.active
        ? '协同推进中'
        : '协同动态'

  const onlineSuffix =
    model.onlineCount > 0 && model.active
      ? ` · ${model.onlineCount} 位在线`
      : model.totalCount > 0 && !model.active
        ? ` · ${model.doneCount || model.totalCount} 位已参与`
        : ''

  const leadEl = makeEl('span', 'tb-ticker-lead', `${statusHead}${onlineSuffix}`)
  const sepEl = makeEl('span', 'tb-ticker-sep', '·')
  sepEl.setAttribute('aria-hidden', 'true')
  const previewEl = makeEl('span', 'tb-ticker-preview', buildTickerPreviewText(model))

  const countText = model.posts.length > 0 ? `看板 (${model.posts.length})` : '看板'
  const ctaEl = makeEl('span', 'tb-ticker-cta', isDrawerOpen ? '收起' : countText)
  ctaEl.appendChild(
    makeSvgIcon(isDrawerOpen ? 'M6 12l4-4 4 4' : 'M8 5l5 5-5 5', 'tb-ticker-chevron'),
  )

  pill.append(dot, leadEl, sepEl, previewEl, ctaEl)
  pill.addEventListener('click', () => {
    onToggleDrawer?.()
  })

  containerEl.appendChild(pill)
  return true
}

function renderPostCard(post) {
  const tagMeta = TEAM_BOARD_TAG_META[post.tag] || TEAM_BOARD_TAG_META.update
  const card = makeEl('article', `tb-post-card is-tag-${tagMeta.tone}`)
  card.dataset.postSeq = String(post.seq || 0)
  card.dataset.postTag = post.tag

  const head = makeEl('div', 'tb-post-head')

  const route = makeEl('div', 'tb-post-route')
  const fromChip = makeEl('span', 'tb-post-sender', post.fromLabel)
  route.appendChild(fromChip)

  if (post.toLabels && post.toLabels.length > 0) {
    const arrow = makeEl('span', 'tb-post-arrow', '→')
    arrow.setAttribute('aria-hidden', 'true')
    route.appendChild(arrow)
    const recipients = makeEl(
      'span',
      'tb-post-recipients',
      post.toLabels.map((lbl) => `@${lbl}`).join(' '),
    )
    route.appendChild(recipients)
  }

  const meta = makeEl('div', 'tb-post-meta')
  meta.appendChild(makeEl('span', `tb-tag-badge is-${tagMeta.tone}`, tagMeta.label))
  const timeStr = formatBoardTime(post.timestamp)
  if (timeStr) {
    meta.appendChild(makeEl('time', 'tb-post-time', timeStr))
  }

  head.append(route, meta)
  const body = makeEl('p', 'tb-post-summary', post.summary)
  card.append(head, body)
  return card
}

/**
 * Render Slide-Over Live Team Board Drawer (`#team-board-drawer-host`).
 * Strictly createElement + textContent ONLY.
 */
export function renderTeamBoardDrawer(
  hostEl,
  model,
  {
    open = false,
    activeFilter = 'all',
    onClose,
    onSelectFilter,
  } = {},
) {
  if (!hostEl) return false
  if (!open) {
    hostEl.classList.add('hidden')
    hostEl.replaceChildren()
    return false
  }

  const safeModel = model || deriveTeamBoardModel()
  hostEl.classList.remove('hidden')
  hostEl.replaceChildren()

  const backdrop = makeEl('div', 'tb-drawer-backdrop')
  backdrop.addEventListener('click', () => onClose?.())

  const panel = makeEl('aside', 'tb-drawer')
  panel.id = 'team-board-drawer'
  panel.setAttribute('role', 'dialog')
  panel.setAttribute('aria-label', '实时团队协同看板')

  // Header: Mode badge + Goal + Close button
  const header = makeEl('header', 'tb-drawer-head')
  const headMain = makeEl('div', 'tb-drawer-head-main')
  const badgeRow = makeEl('div', 'tb-drawer-badge-row')

  const modeBadge = makeEl(
    'span',
    `tb-mode-badge${safeModel.mode === 'swarm' ? ' is-swarm' : ' is-teamwork'}`,
    safeModel.mode === 'swarm' ? '专家团作战' : '标准协同',
  )
  const liveBadge = makeEl(
    'span',
    `tb-live-state${safeModel.active ? ' is-active' : ' is-settled'}`,
    safeModel.active ? '实时推进中' : '阶段已同步',
  )
  badgeRow.append(modeBadge, liveBadge)

  const goalTitle = makeEl('h3', 'tb-goal-title', safeModel.goalTitle)
  headMain.append(badgeRow, goalTitle)
  if (safeModel.goalLine) {
    headMain.appendChild(makeEl('p', 'tb-goal-line', safeModel.goalLine))
  }

  const closeBtn = makeEl('button', 'tb-drawer-close', '×')
  closeBtn.type = 'button'
  closeBtn.id = 'btn-team-board-close'
  closeBtn.setAttribute('aria-label', '关闭实时协同看板')
  closeBtn.addEventListener('click', () => onClose?.())

  header.append(headMain, closeBtn)
  panel.appendChild(header)

  // Compact Thread Progress Pills
  if (safeModel.threads.length > 0) {
    const threadsSection = makeEl('section', 'tb-section tb-threads-section')
    threadsSection.setAttribute('aria-label', '并行进度')
    const threadsGrid = makeEl('div', 'tb-threads-grid')

    for (const thread of safeModel.threads) {
      const pill = makeEl(
        'div',
        `tb-thread-pill${thread.progress >= 100 ? ' is-complete' : ''}`,
      )
      pill.dataset.threadId = thread.id
      const top = makeEl('div', 'tb-thread-top')
      top.append(
        makeEl('span', 'tb-thread-title', thread.title),
        makeEl('span', 'tb-thread-pct', `${thread.progress}%`),
      )
      const track = makeEl('div', 'tb-thread-bar-track')
      const fill = makeEl('div', 'tb-thread-bar-fill')
      fill.style.width = `${thread.progress}%`
      track.appendChild(fill)
      pill.append(top, track)
      threadsGrid.appendChild(pill)
    }

    threadsSection.appendChild(threadsGrid)
    panel.appendChild(threadsSection)
  }

  // Live Roster Status Dots
  if (safeModel.roster.length > 0) {
    const rosterSection = makeEl('section', 'tb-section tb-roster-section')
    rosterSection.setAttribute('aria-label', '在线专才状态')
    const rosterHead = makeEl('div', 'tb-section-label', `专才席位 (${safeModel.roster.length})`)
    const rosterList = makeEl('div', 'tb-roster-list')

    for (const member of safeModel.roster) {
      const meta = TEAM_BOARD_ROSTER_STATE_META[member.state] || TEAM_BOARD_ROSTER_STATE_META.waiting
      const chip = makeEl('div', `tb-roster-chip ${meta.className}`)
      chip.dataset.memberName = member.name
      chip.dataset.memberState = member.state

      const dot = makeEl('span', `tb-roster-dot ${meta.className}`)
      dot.setAttribute('aria-hidden', 'true')
      if (member.state === 'done') {
        dot.textContent = '✓'
      }
      chip.append(
        dot,
        makeEl('span', 'tb-roster-name', member.label),
        makeEl('span', 'tb-roster-state', meta.label),
      )
      rosterList.appendChild(chip)
    }

    rosterSection.append(rosterHead, rosterList)
    panel.appendChild(rosterSection)
  }

  // Live Post Conversation Feed
  const feedSection = makeEl('section', 'tb-feed-section')
  feedSection.setAttribute('aria-label', '专才交流动态')

  const feedHead = makeEl('div', 'tb-feed-head')
  feedHead.appendChild(
    makeEl('span', 'tb-section-label', `交流动态 (${safeModel.posts.length})`),
  )

  if (safeModel.posts.length >= 4 && typeof onSelectFilter === 'function') {
    const filters = [
      { id: 'all', label: '全部' },
      { id: 'handoff', label: '交接' },
      { id: 'qa', label: '挑刺与验收' },
    ]
    const filterBar = makeEl('div', 'tb-feed-filters')
    for (const f of filters) {
      const btn = makeEl(
        'button',
        `tb-filter-btn${activeFilter === f.id ? ' is-active' : ''}`,
        f.label,
      )
      btn.type = 'button'
      btn.dataset.filter = f.id
      btn.addEventListener('click', () => onSelectFilter(f.id))
      filterBar.appendChild(btn)
    }
    feedHead.appendChild(filterBar)
  }
  feedSection.appendChild(feedHead)

  const filteredPosts = safeModel.posts.filter((p) => {
    if (activeFilter === 'handoff') return p.tag === 'handoff'
    if (activeFilter === 'qa') {
      return p.tag === 'challenge' || p.tag === 'fix' || p.tag === 'verified'
    }
    return true
  })

  const feedList = makeEl('div', 'tb-feed-list')
  if (filteredPosts.length === 0) {
    feedList.appendChild(
      makeEl(
        'div',
        'tb-feed-empty',
        safeModel.active
          ? '专才正在整理首轮上下文，最新协作交流将实时呈现在此处…'
          : '暂无符合筛选条件的协作交流记录。',
      ),
    )
  } else {
    // Show newest posts at the top so the user sees live momentum immediately without scrolling
    for (let i = filteredPosts.length - 1; i >= 0; i -= 1) {
      feedList.appendChild(renderPostCard(filteredPosts[i]))
    }
  }

  feedSection.appendChild(feedList)
  panel.appendChild(feedSection)

  hostEl.append(backdrop, panel)
  return true
}

function resolveSwarmEntitlementDecision(state, commerceKit) {
  const kit = commerceKit || DefaultCommerceKit
  const isKitInstance = Boolean(kit && typeof kit.getState === 'function')
  if (kit && typeof kit.getEntitlementDecision === 'function') {
    const decision = isKitInstance
      ? kit.getEntitlementDecision('collaborationModes', { requestedValue: 'swarm' })
      : kit.getEntitlementDecision(state, 'collaborationModes', { requestedValue: 'swarm' })
    if (decision && typeof decision === 'object') {
      return decision
    }
  }
  if (kit && typeof kit.hasEntitlement === 'function') {
    const allowed = Boolean(
      isKitInstance
        ? kit.hasEntitlement('collaborationModes', 'swarm')
        : kit.hasEntitlement(state, 'collaborationModes', 'swarm'),
    )
    return {
      allowed,
      key: 'collaborationModes',
      requestedValue: 'swarm',
      requiredPlanId: null,
      requiredPlanName: null,
    }
  }
  // Fail-closed when entitlements engine is unavailable or hasn't hydrated yet
  const values = state?.entitlements?.values || state?.me?.entitlements?.values
  const modes = values?.collaborationModes
  const allowed = Array.isArray(modes) && modes.includes('swarm')
  const upgradeTarget =
    state?.entitlements?.upgradePathByFeature?.collaborationModes ||
    state?.me?.entitlements?.upgradePathByFeature?.collaborationModes ||
    null
  return {
    allowed,
    key: 'collaborationModes',
    requestedValue: 'swarm',
    requiredPlanId: upgradeTarget?.planId || null,
    requiredPlanName: upgradeTarget?.planName || null,
  }
}

/**
 * Render subtle Collaboration Mode Pill (`标准协同` / `专家团作战 🔒`) next to composer controls.
 * Driven 100% by `CommerceKit.requireEntitlement(state, 'collaborationModes', { requestedValue: 'swarm' })`
 * — ZERO hardcoded plan names!
 */
export function renderCollaborationModePill(
  containerEl,
  {
    state = null,
    commerceKit = null,
    selectedMode = 'teamwork',
    disabled = false,
    visible = true,
    openBillingModal = null,
    onChangeMode,
    onEntitlementBlocked,
  } = {},
) {
  if (!containerEl) return { selectedMode: 'teamwork', swarmAllowed: false, decision: null }

  if (!visible) {
    containerEl.classList.add('hidden')
    containerEl.replaceChildren()
    return { selectedMode: 'teamwork', swarmAllowed: false, decision: null }
  }

  const decision = resolveSwarmEntitlementDecision(state, commerceKit)
  const swarmAllowed = Boolean(decision?.allowed)
  const effectiveMode = selectedMode === 'swarm' && swarmAllowed ? 'swarm' : 'teamwork'

  containerEl.classList.remove('hidden')
  containerEl.replaceChildren()

  const group = makeEl('div', 'tb-mode-pill')
  group.id = 'composer-collab-mode-pill'
  group.setAttribute('role', 'radiogroup')
  group.setAttribute('aria-label', '协作模式选择')

  const teamworkBtn = makeEl(
    'button',
    `tb-mode-option${effectiveMode === 'teamwork' ? ' is-selected' : ''}`,
    '标准协同',
  )
  teamworkBtn.type = 'button'
  teamworkBtn.id = 'btn-collab-mode-teamwork'
  teamworkBtn.dataset.mode = 'teamwork'
  teamworkBtn.setAttribute('role', 'radio')
  teamworkBtn.setAttribute('aria-checked', String(effectiveMode === 'teamwork'))
  teamworkBtn.disabled = Boolean(disabled)
  teamworkBtn.title = '标准协同：快速响应 + 轻量化子专才并行'
  teamworkBtn.addEventListener('click', () => {
    if (disabled) return
    onChangeMode?.('teamwork')
  })

  const swarmBtn = makeEl(
    'button',
    `tb-mode-option is-swarm-opt${effectiveMode === 'swarm' ? ' is-selected' : ''}${
      !swarmAllowed ? ' is-locked' : ''
    }`,
  )
  swarmBtn.type = 'button'
  swarmBtn.id = 'btn-collab-mode-swarm'
  swarmBtn.dataset.mode = 'swarm'
  swarmBtn.dataset.locked = String(!swarmAllowed)
  swarmBtn.setAttribute('role', 'radio')
  swarmBtn.setAttribute('aria-checked', String(effectiveMode === 'swarm'))
  swarmBtn.disabled = Boolean(disabled)

  const swarmLabel = makeEl('span', 'tb-mode-option-label', '专家团作战')
  swarmBtn.appendChild(swarmLabel)
  if (!swarmAllowed) {
    const lockBadge = makeEl('span', 'tb-mode-lock', '🔒')
    lockBadge.setAttribute('aria-hidden', 'true')
    swarmBtn.appendChild(lockBadge)
    swarmBtn.title = decision?.requiredPlanName
      ? `升级至「${decision.requiredPlanName}」即可解锁专家团作战与实时交流看板`
      : '当前套餐暂未解锁专家团作战，点击查看升级方案'
  } else {
    swarmBtn.title = '专家团作战：多专才实时对话、交叉复核与看板直播'
  }

  swarmBtn.addEventListener('click', () => {
    if (disabled) return
    const kit = commerceKit || DefaultCommerceKit
    if (kit && typeof kit.requireEntitlement === 'function') {
      const handlers = {
        onAllowed: () => {
          onChangeMode?.('swarm')
        },
        onBlocked: (blockedDecision, unlockContext) => {
          onEntitlementBlocked?.(blockedDecision || decision, unlockContext || null)
        },
        ...(typeof openBillingModal === 'function' ? { openBillingModal } : {}),
      }
      if (typeof kit.getState === 'function') {
        kit.requireEntitlement('collaborationModes', { requestedValue: 'swarm' }, handlers)
      } else {
        kit.requireEntitlement(state, 'collaborationModes', { requestedValue: 'swarm' }, handlers)
      }
      return
    }
    if (swarmAllowed) {
      onChangeMode?.('swarm')
    } else {
      onEntitlementBlocked?.(decision, null)
    }
  })

  group.append(teamworkBtn, swarmBtn)
  containerEl.appendChild(group)
  return { selectedMode: effectiveMode, swarmAllowed, decision }
}

/**
 * Stateful, reusable Team Board Kit controller for mounting Ticker + Slide-Over Drawer + Mode Pill.
 */
export function createTeamBoardKit({
  tickerEl = null,
  drawerHostEl = null,
  activityTraceEl = null,
  modePillEl = null,
  hybridMountEl = null,
  hybridRootEl = null,
  commerceKit = null,
  openBillingModal = null,
  staleThresholdMs = DEFAULT_STALE_WARN_MS,
  onModeChange,
  onEntitlementBlocked,
  onJumpDoc = null,
} = {}) {
  let isDrawerOpen = false
  let isActivityExpanded = false
  let activeFilter = 'all'
  let selectedMode = 'teamwork'
  let currentEvents = []
  let currentStudioStatus = null
  let currentBoardPosts = []
  let currentBoardSnapshot = null
  let currentDefinition = null
  let currentState = null
  let currentCommerceKit = commerceKit
  let modePillVisible = true
  let modePillDisabled = false
  let lastModel = deriveTeamBoardModel()
  let livenessTickTimer = null

  const hasDomLookup =
    typeof document !== 'undefined' && typeof document.getElementById === 'function'
  const resolvedHybridMount =
    hybridMountEl || (hasDomLookup ? document.getElementById('v5-swarm-board-mount') : null)
  const resolvedHybridRoot =
    hybridRootEl || (hasDomLookup ? document.getElementById('v5-swarm-root') : null)
  const hybridBoard = resolvedHybridMount
    ? mountV5SwarmHybridBoard({
        mountEl: resolvedHybridMount,
        rootEl: resolvedHybridRoot,
        onJumpDoc,
        forceNew: Boolean(hybridMountEl),
      })
    : null

  const stopLivenessTick = () => {
    if (livenessTickTimer) {
      clearInterval(livenessTickTimer)
      livenessTickTimer = null
    }
  }

  const syncLivenessTick = (shouldRun) => {
    if (!activityTraceEl || !shouldRun) {
      stopLivenessTick()
      return
    }
    if (livenessTickTimer) return
    livenessTickTimer = setInterval(() => {
      tickLiveActivityElapsed(activityTraceEl, { nowMs: Date.now(), staleThresholdMs })
    }, 1000)
    livenessTickTimer.unref?.()
  }

  const handleKeyDown = (evt) => {
    if (isDrawerOpen && evt?.key === 'Escape') {
      closeDrawer()
    }
  }

  if (typeof globalThis.addEventListener === 'function') {
    globalThis.addEventListener('keydown', handleKeyDown)
  }

  function renderAll() {
    lastModel = deriveTeamBoardModel({
      events: currentEvents,
      studioStatus: currentStudioStatus,
      boardPosts: currentBoardPosts,
      boardSnapshot: currentBoardSnapshot,
      definition: currentDefinition,
      collaborationMode: selectedMode,
    })

    if (tickerEl) {
      renderTeamBoardTicker(tickerEl, lastModel, {
        isDrawerOpen,
        onToggleDrawer: () => toggleDrawer(),
      })
    }

    if (activityTraceEl) {
      renderLiveActivityTrace(activityTraceEl, lastModel, {
        expanded: isActivityExpanded,
        nowMs: Date.now(),
        staleThresholdMs,
        onToggleExpand: (next) => {
          isActivityExpanded = Boolean(next)
          renderAll()
        },
      })
      syncLivenessTick(
        lastModel.nonWarnActivitySteps.length > 0 &&
          (lastModel.active || lastModel.hasRunningActivityStep),
      )
    }

    if (drawerHostEl) {
      renderTeamBoardDrawer(drawerHostEl, lastModel, {
        open: isDrawerOpen,
        activeFilter,
        onClose: () => closeDrawer(),
        onSelectFilter: (nextFilter) => {
          activeFilter = nextFilter
          renderAll()
        },
      })
    }

    if (modePillEl) {
      const res = renderCollaborationModePill(modePillEl, {
        state: currentState,
        commerceKit: currentCommerceKit,
        selectedMode,
        disabled: modePillDisabled,
        visible: modePillVisible,
        openBillingModal,
        onChangeMode: (nextMode) => {
          setCollaborationMode(nextMode)
        },
        onEntitlementBlocked: (decision, unlockContext) => {
          onEntitlementBlocked?.(decision, unlockContext)
        },
      })
      if (selectedMode === 'swarm' && !res.swarmAllowed) {
        selectedMode = 'teamwork'
      }
    }

    if (hybridBoard) {
      hybridBoard.sync({ teamBoardModel: lastModel })
    }

    return lastModel
  }

  function openDrawer() {
    if (isDrawerOpen) return
    isDrawerOpen = true
    renderAll()
  }

  function closeDrawer() {
    if (!isDrawerOpen) return
    isDrawerOpen = false
    renderAll()
  }

  function toggleDrawer() {
    isDrawerOpen = !isDrawerOpen
    renderAll()
  }

  function setCollaborationMode(nextMode) {
    const normalized = nextMode === 'swarm' ? 'swarm' : 'teamwork'
    selectedMode = normalized
    renderAll()
    onModeChange?.(selectedMode)
  }

  function sync({
    events,
    studioStatus,
    boardPosts,
    boardSnapshot,
    definition,
    state,
    commerceKit: nextCommerceKit,
    showModePill,
    disableModePill,
  } = {}) {
    if (events !== undefined) currentEvents = Array.isArray(events) ? events : []
    if (studioStatus !== undefined) currentStudioStatus = studioStatus
    if (boardPosts !== undefined) currentBoardPosts = Array.isArray(boardPosts) ? boardPosts : []
    if (boardSnapshot !== undefined) currentBoardSnapshot = boardSnapshot
    if (definition !== undefined) currentDefinition = definition
    if (state !== undefined) currentState = state
    if (nextCommerceKit !== undefined) currentCommerceKit = nextCommerceKit
    if (showModePill !== undefined) modePillVisible = Boolean(showModePill)
    if (disableModePill !== undefined) modePillDisabled = Boolean(disableModePill)
    return renderAll()
  }

  function ingestEvent(evt) {
    if (!evt || typeof evt !== 'object') return lastModel
    const payload = evt.payload && typeof evt.payload === 'object' ? evt.payload : evt
    if (payload.kind === 'swarm_board_snapshot') {
      currentBoardSnapshot = payload.snapshot || payload
    } else if (payload.kind === 'swarm_board_post') {
      currentBoardPosts = [...currentBoardPosts, evt].slice(-MAX_BOARD_POSTS)
    } else {
      currentEvents = [...currentEvents, evt]
    }
    return renderAll()
  }

  function ingestStudioStatus(status) {
    currentStudioStatus = status || null
    return renderAll()
  }

  function reset() {
    stopLivenessTick()
    currentEvents = []
    currentStudioStatus = null
    currentBoardPosts = []
    currentBoardSnapshot = null
    isDrawerOpen = false
    isActivityExpanded = false
    activeFilter = 'all'
    hybridBoard?.reset?.()
    return renderAll()
  }

  function destroy() {
    stopLivenessTick()
    if (typeof globalThis.removeEventListener === 'function') {
      globalThis.removeEventListener('keydown', handleKeyDown)
    }
    isDrawerOpen = false
    hybridBoard?.destroy?.()
    tickerEl?.replaceChildren()
    tickerEl?.classList.add('hidden')
    drawerHostEl?.replaceChildren()
    drawerHostEl?.classList.add('hidden')
    activityTraceEl?.replaceChildren()
    activityTraceEl?.classList.add('hidden')
    modePillEl?.replaceChildren()
  }

  return {
    sync,
    ingestEvent,
    ingestStudioStatus,
    openDrawer,
    closeDrawer,
    toggleDrawer,
    getCollaborationMode: () => selectedMode,
    setCollaborationMode,
    getModel: () => lastModel,
    getHybridBoard: () => hybridBoard,
    isDrawerOpen: () => isDrawerOpen,
    reset,
    destroy,
  }
}
