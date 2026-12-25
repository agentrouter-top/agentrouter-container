// Left 60% Hybrid Magazine×CLI Swarm Board Live Payload Builder & Wire Mappers.
// Implements docs/V5_MODULE_CONTRACTS.md §5.3 with guaranteed-valid compact JSON.
import { createHash } from 'node:crypto'
import type { PostAgentEventInput } from '@agentrouter-top/container-protocol'
import { extractSafeCustomerBasename } from './cli-thought-sanitizer.ts'
import { formatHonestModelDisplayName, sanitizeHonestTaskName } from './live-process-telemetry.ts'
import type {
  SwarmBoardLivePayload,
  SwarmBoardLivePostDocJump,
  SwarmBoardLivePostItem,
  SwarmBoardLiveRosterItem,
} from './types.ts'

function truncateChars(text: string, maxChars: number): string {
  const arr = Array.from(text)
  if (arr.length <= maxChars) return text
  if (maxChars <= 1) return arr.slice(0, Math.max(0, maxChars)).join('')
  return `${arr.slice(0, maxChars - 1).join('').trimEnd()}…`
}

/** Format an ISO timestamp into deterministic `"HH:MM"` (UTC) for CLI swarm board rows. */
export function formatCliHHMM(isoTimestamp: string): string {
  const ms = Date.parse(isoTimestamp)
  if (!Number.isFinite(ms)) return '00:00'
  const d = new Date(ms)
  return `${String(d.getUTCHours()).padStart(2, '0')}:${String(d.getUTCMinutes()).padStart(2, '0')}`
}

/** Format elapsed age relative to `nowMs` (`"刚刚"`, `"34s ago"`, `"2m ago"`, `"1h ago"`). */
export function formatRelativeAgo(isoTimestamp: string | undefined, nowMs: number): string {
  const ms = isoTimestamp ? Date.parse(isoTimestamp) : Number.NaN
  if (!Number.isFinite(ms)) return '刚刚'
  const diffSec = Math.max(0, Math.floor((nowMs - ms) / 1000))
  if (diffSec < 15) return '刚刚'
  if (diffSec < 60) return `${diffSec}s ago`
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)}m ago`
  return `${Math.floor(diffSec / 3600)}h ago`
}

/** Extract safe document jump metadata from a sanitized swarm post string (e.g. `技术方案总稿_v2.4.docx §4.2`). */
export function extractDocJumpFromText(
  text: string,
  knownFileNames?: ReadonlyMap<string, string>,
): SwarmBoardLivePostDocJump | undefined {
  if (!text) return undefined
  const docMatch = text.match(/([A-Za-z0-9\u4e00-\u9fff._\-（）()]+?\.(?:docx|doc|pdf|xlsx|xls|csv|pptx|md|png|jpg|jpeg))/i)
  const safeName = docMatch?.[1] ? extractSafeCustomerBasename(docMatch[1]) : undefined
  if (!safeName) return undefined
  const sectionMatch = text.match(/(§\s*\d+(?:\.\d+)*|第\s*[0-9一二三四五六七八九十百]+[章节条])/)
  const pageMatch = text.match(/\bP\.?\s*(\d{1,5})\b/i)
  let fileId: string | undefined
  if (knownFileNames) {
    for (const [id, fname] of knownFileNames.entries()) {
      if (fname === safeName) {
        fileId = id
        break
      }
    }
  }
  return {
    ...(fileId ? { fileId } : {}),
    path: safeName,
    ...(sectionMatch?.[1] ? { section: sectionMatch[1].replace(/\s+/g, '') } : {}),
    ...(pageMatch?.[1] ? { page: Number(pageMatch[1]) } : {}),
  }
}

export interface BuildSwarmLivePostItemInput {
  seq: number
  fromAgent: string
  fromLabel: string
  toAgents: readonly string[]
  toLabels: readonly string[]
  tag: 'handoff' | 'challenge' | 'fix' | 'verified' | 'done' | 'update'
  summary: string
  timestamp: string
  isStall?: boolean
}

/** Build a single `SwarmBoardLivePostItem` with HH:MM clock, relative age, tag, preview & docJump. */
export function buildSwarmBoardLivePostItem(
  p: BuildSwarmLivePostItemInput,
  options: { knownFileNames?: ReadonlyMap<string, string>; nowMs?: number } = {},
): SwarmBoardLivePostItem {
  const nowMs = options.nowMs ?? Date.now()
  const mappedTag: SwarmBoardLivePostItem['tag'] = p.isStall
    ? 'stall'
    : p.tag === 'verified'
      ? 'pass'
      : p.tag === 'update'
        ? ''
        : p.tag
  const mentionPrefix = p.toAgents.length > 0 ? `@${p.toAgents[0]} ` : ''
  const docJump = extractDocJumpFromText(p.summary, options.knownFileNames)
  return {
    seq: p.seq,
    time: formatCliHHMM(p.timestamp),
    fullTime: p.timestamp,
    who: sanitizeHonestTaskName(p.fromAgent, p.fromLabel || p.fromAgent),
    ago: formatRelativeAgo(p.timestamp, nowMs),
    tag: mappedTag,
    preview: truncateChars(`${mentionPrefix}${p.summary}`.trim(), 120),
    detail: p.summary,
    ...(docJump ? { docJump } : {}),
  }
}

export interface BuildSwarmLivePayloadInput {
  swarmId: string
  title: string
  postCount: number
  threads: ReadonlyArray<{
    id: string
    title: string
    progress: number
    completedTasks?: number
    totalTasks?: number
  }>
  roster: ReadonlyArray<{
    name: string
    label?: string
    model?: string | null
    state: 'working' | 'waiting' | 'done' | 'stopped' | 'error'
    lastPostAt?: string
  }>
  completedFolded?: readonly string[]
  posts: ReadonlyArray<BuildSwarmLivePostItemInput>
  knownFileNames?: ReadonlyMap<string, string>
  nowMs?: number
}

/** Build Left 60% Hybrid Magazine×CLI Swarm Board live payload (`docs/V5_MODULE_CONTRACTS.md` §5.3). */
export function buildSwarmBoardLivePayload(input: BuildSwarmLivePayloadInput): SwarmBoardLivePayload {
  const nowMs = input.nowMs ?? Date.now()
  const streams = input.threads.slice(0, 6).map((t) => {
    const total = Math.max(1, t.totalTasks ?? 1)
    const done = Math.min(
      total,
      t.completedTasks !== undefined
        ? Math.max(0, t.completedTasks)
        : Math.round((Math.max(0, Math.min(100, t.progress)) / 100) * total),
    )
    return { name: t.title, done, total }
  })
  const doneMilestones = streams.reduce((acc, s) => acc + s.done, 0)
  const totalMilestones = streams.reduce((acc, s) => acc + s.total, 0)
  const percent =
    totalMilestones > 0
      ? Math.max(0, Math.min(100, Math.round((doneMilestones / totalMilestones) * 100)))
      : input.roster.length > 0
        ? Math.round((input.roster.filter((m) => m.state === 'done').length / input.roster.length) * 100)
        : 0

  const activeRoster: SwarmBoardLiveRosterItem[] = []
  const foldedSet = new Set<string>(input.completedFolded ?? [])
  for (const m of input.roster) {
    if (m.state === 'done' && m.name !== 'coordinator') {
      foldedSet.add(m.name)
      continue
    }
    activeRoster.push({
      name: sanitizeHonestTaskName(m.name, m.name),
      model: formatHonestModelDisplayName(m.model) ?? '',
      status: m.state,
      lastPostAgo: formatRelativeAgo(m.lastPostAt, nowMs),
    })
  }

  const posts: SwarmBoardLivePostItem[] = input.posts
    .slice(-30)
    .map((p) => buildSwarmBoardLivePostItem(p, { knownFileNames: input.knownFileNames, nowMs }))

  return {
    swarmId: input.swarmId,
    title: sanitizeHonestTaskName(input.title, '专家团协同白板', { maxChars: 80 }),
    postCount: Math.max(input.postCount, posts.length > 0 ? posts[posts.length - 1]!.seq : 0),
    overview: { percent, doneMilestones, totalMilestones, streams },
    roster: activeRoster,
    completedFolded: [...foldedSet].slice(0, 24),
    posts,
  }
}

function serializeCompactSwarmSnapshotJson(
  payload: SwarmBoardLivePayload,
  maxChars = 1_900,
): string {
  const compactPosts = payload.posts.slice(-6).map((p) => ({
    seq: p.seq,
    time: p.time,
    who: p.who,
    tag: p.tag,
    preview: truncateChars(p.preview, 80),
    ...(p.docJump ? { docJump: p.docJump } : {}),
  }))
  const base = {
    swarmId: payload.swarmId,
    title: truncateChars(payload.title, 64),
    postCount: payload.postCount,
    overview: {
      ...payload.overview,
      streams: payload.overview.streams.slice(0, 6).map((s) => ({
        name: truncateChars(s.name, 28),
        done: s.done,
        total: s.total,
      })),
    },
    roster: payload.roster.slice(0, 10),
    completedFolded: payload.completedFolded.slice(0, 12),
  }
  const withPosts = JSON.stringify({ ...base, posts: compactPosts })
  if (withPosts.length <= maxChars) return withPosts
  const withoutPosts = JSON.stringify(base)
  if (withoutPosts.length <= maxChars) return withoutPosts
  const slim = JSON.stringify({
    ...base,
    roster: payload.roster.slice(0, 6),
    completedFolded: payload.completedFolded.slice(0, 6),
  })
  if (slim.length <= maxChars) return slim
  return JSON.stringify({
    swarmId: base.swarmId,
    title: truncateChars(base.title, 36),
    postCount: base.postCount,
    overview: {
      percent: base.overview.percent,
      doneMilestones: base.overview.doneMilestones,
      totalMilestones: base.overview.totalMilestones,
      streams: base.overview.streams.slice(0, 4),
    },
    roster: payload.roster.slice(0, 4),
    completedFolded: payload.completedFolded.slice(0, 4),
  })
}

/** Map a `SwarmBoardLivePayload` into a compact `team_activity` (`taskType: 'swarm_snapshot'`) event. */
export function mapSwarmLiveSnapshotToAgentEvent(
  payload: SwarmBoardLivePayload,
  ctx: { projectId: string; emitSeq?: number },
): PostAgentEventInput {
  const safeSwarm = payload.swarmId.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 48) || 'live'
  const json = serializeCompactSwarmSnapshotJson(payload)
  const digest = createHash('sha256').update(json).digest('hex').slice(0, 12)
  const anyWorking = payload.roster.some((m) => m.status === 'working')

  return {
    idempotencyKey: `sws:${ctx.projectId}:${safeSwarm}:${ctx.emitSeq ?? digest}`.slice(0, 128),
    actor: {
      name: 'coordinator',
      agentRole: 'coordinator',
      agentLabel: 'coordinator',
      waveId: `swarm_${safeSwarm}`,
      dispatchId: `swarm_snap_${safeSwarm}`,
    },
    payload: {
      kind: 'team_activity',
      agentRole: 'coordinator',
      agentLabel: 'coordinator',
      status: anyWorking ? 'working' : 'done',
      waveId: `swarm_${safeSwarm}`,
      dispatchId: `swarm_snap_${safeSwarm}`,
      taskType: 'swarm_snapshot',
      targetScope: `swarm|${payload.overview.percent}|${payload.postCount}`,
      targetSection: payload.title.slice(0, 256),
      summary: json,
      progress: payload.overview.percent,
      lane: 'worker',
    },
  }
}

/** Map a single `SwarmBoardLivePostItem` into a compact `team_activity` (`taskType: 'swarm_post'`) event. */
export function mapSwarmLivePostToAgentEvent(
  swarmId: string,
  post: SwarmBoardLivePostItem,
  ctx: { projectId: string },
): PostAgentEventInput {
  const safeSwarm = swarmId.replace(/[^a-zA-Z0-9_-]/g, '').slice(0, 48) || 'live'
  const buildPostJson = (detailMax: number) =>
    JSON.stringify({
      seq: post.seq,
      time: post.time,
      fullTime: post.fullTime,
      who: post.who,
      ago: post.ago,
      tag: post.tag,
      preview: truncateChars(post.preview, 140),
      detail: truncateChars(post.detail, detailMax),
      ...(post.docJump ? { docJump: post.docJump } : {}),
    })
  let compact = buildPostJson(700)
  if (compact.length > 1_950) compact = buildPostJson(320)
  if (compact.length > 1_950) compact = buildPostJson(120)

  return {
    idempotencyKey: `swp:${ctx.projectId}:${safeSwarm}:${post.seq}`.slice(0, 128),
    actor: {
      name: post.who.slice(0, 120),
      agentRole: post.who.slice(0, 64),
      agentLabel: post.who.slice(0, 120),
      waveId: `swarm_${safeSwarm}`,
      dispatchId: `swarm_post_${post.seq}`,
    },
    payload: {
      kind: 'team_activity',
      agentRole: post.who.slice(0, 64),
      agentLabel: post.who.slice(0, 120),
      status: post.tag === 'done' || post.tag === 'pass' ? 'done' : 'working',
      waveId: `swarm_${safeSwarm}`,
      dispatchId: `swarm_post_${post.seq}`,
      taskType: 'swarm_post',
      targetScope: `swarm|${post.tag || 'update'}|${post.seq}`,
      targetSection: post.preview.slice(0, 256),
      summary: compact,
      ...(post.tag === 'done' ? { progress: 100 } : {}),
      lane: 'worker',
    },
  }
}
