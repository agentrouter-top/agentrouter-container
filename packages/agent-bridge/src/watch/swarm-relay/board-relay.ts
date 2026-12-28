// Incremental Antigravity Native Swarm Board Relay.
// Tails `<appDataDir>/brain/<conversationId>/.system_generated/swarm/{swarm.json,plan.json,members.json,board.jsonl}`
// using tracked byte offsets & monotonic `lastSeq` (zero duplicate replays).
import path from 'node:path'
import type { CliStreamProfile, SpecialistRoleProfile } from '@agentrouter-top/container-protocol'
import { TurnEdgeBudget, resolveCliStreamProfile } from '../../edge-filter.ts'
import { BackgroundTasksTracker, buildSwarmBoardLivePayload } from '../live-process-telemetry.ts'
import type { CollaborationMode } from '../types.ts'
import {
  dispatchSwarmBoardEvent,
  readIncrementalBoardLines,
  readJsonFileSoft,
  type IncrementalBoardCursor,
} from './board-io.ts'
import { normalizeTimestampIso, parseSwarmRoster, parseSwarmThreads } from './board-parser.ts'
import {
  classifySwarmPostTag,
  extractSwarmMentions,
  formatSwarmAgentLabel,
  getAgySwarmDir,
  sanitizeSwarmPostText,
  stableHash,
} from './post-sanitizer.ts'
import {
  DEFAULT_MAX_POSTS_PER_POLL,
  DEFAULT_MAX_SUMMARY_CHARS,
  DEFAULT_MIN_EMIT_INTERVAL_MS,
  DEFAULT_POLL_INTERVAL_MS,
  type RawMembersJson,
  type RawPlanJson,
  type RawSwarmJson,
  type SwarmBoardPost,
  type SwarmBoardRelayEvent,
  type SwarmBoardRelayOptions,
  type SwarmBoardRelayPollResult,
  type SwarmBoardRelayStats,
  type SwarmBoardSnapshot,
  type SwarmBoardTeamEventSink,
} from './types.ts'

/**
 * Incrementally tails Antigravity native swarm board files for a single conversation
 * and streams sanitized, bounded, throttled updates to the container backend.
 */
export class SwarmBoardRelay {
  readonly projectId: string
  readonly conversationId: string
  readonly swarmDir: string
  readonly collaborationMode: CollaborationMode

  private readonly client: SwarmBoardTeamEventSink
  private readonly cliStreamProfile: CliStreamProfile
  private readonly turnBudget: TurnEdgeBudget
  private readonly secrets: readonly string[]
  private readonly specialists?: readonly Pick<SpecialistRoleProfile, 'id' | 'label'>[]
  private readonly knownFileNames?: ReadonlyMap<string, string>
  private readonly turnKey: string
  private readonly coordinatorModel?: string | null
  private readonly pollIntervalMs: number
  private readonly minEmitIntervalMs: number
  private readonly maxPostsPerPoll: number
  private readonly maxSummaryChars: number
  private readonly emitProtocolEvents: boolean
  private readonly now: () => number
  private readonly onLog?: SwarmBoardRelayOptions['onLog']

  private readonly boardCursor: IncrementalBoardCursor = {
    byteOffset: 0,
    partialLineBuffer: '',
  }
  private lastSeq = 0
  private lastSnapshotHash = ''
  private lastEmitAtMs = 0
  private swarmStartedAtIso: string | null = null
  private pendingPosts: SwarmBoardPost[] = []
  private readonly recentPosts: SwarmBoardPost[] = []
  private readonly stallPostSeqs = new Set<number>()
  private readonly memberLastPostAt = new Map<string, string>()
  private latestSnapshot: SwarmBoardSnapshot | null = null
  private readonly doneAgents = new Set<string>()
  private readonly bgTracker = new BackgroundTasksTracker()
  private timer: ReturnType<typeof setInterval> | null = null
  private pollInFlight: Promise<SwarmBoardRelayPollResult> | null = null
  private stopped = false

  private postsEmitted = 0
  private snapshotsEmitted = 0
  private postsSuppressed = 0
  private protocolSnapshotSeq = 0

  constructor(options: SwarmBoardRelayOptions) {
    this.projectId = options.projectId
    this.conversationId = options.conversationId.trim()
    this.swarmDir = getAgySwarmDir(this.conversationId, {
      appDataDir: options.appDataDir,
      env: options.env,
    })
    this.client = options.client
    this.cliStreamProfile = options.cliStreamProfile ?? resolveCliStreamProfile(null)
    this.turnBudget =
      options.turnBudget ?? new TurnEdgeBudget(this.cliStreamProfile.maxPayloadBytesPerTurn)
    this.secrets = options.secrets ?? []
    this.specialists = options.specialists
    this.knownFileNames = options.knownFileNames
    this.turnKey = options.turnKey ?? `swarm:${this.conversationId.slice(0, 32)}`
    this.coordinatorModel = options.coordinatorModel
    this.collaborationMode = options.collaborationMode ?? 'swarm'
    this.pollIntervalMs = Math.max(200, options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS)
    this.minEmitIntervalMs = Math.max(0, options.minEmitIntervalMs ?? DEFAULT_MIN_EMIT_INTERVAL_MS)
    this.maxPostsPerPoll = Math.max(1, options.maxPostsPerPoll ?? DEFAULT_MAX_POSTS_PER_POLL)
    this.maxSummaryChars = Math.max(40, options.maxSummaryChars ?? DEFAULT_MAX_SUMMARY_CHARS)
    this.emitProtocolEvents =
      options.emitProtocolEvents ??
      (typeof options.client.postEvent === 'function' &&
        typeof options.client.postTeamEvent !== 'function')
    this.now = options.now ?? (() => Date.now())
    this.onLog = options.onLog
  }

  getStats(): SwarmBoardRelayStats {
    return {
      byteOffset: this.boardCursor.byteOffset,
      lastSeq: this.lastSeq,
      postsEmitted: this.postsEmitted,
      snapshotsEmitted: this.snapshotsEmitted,
      postsSuppressed: this.postsSuppressed,
      bytesSaved: this.turnBudget.bytesSaved,
      running: this.timer !== null && !this.stopped,
    }
  }

  start(): void {
    if (this.stopped || this.timer) return
    this.timer = setInterval(() => {
      if (this.stopped) return
      void this.pollOnce().catch(() => {})
    }, this.pollIntervalMs)
    this.timer.unref?.()
    // Fire an immediate non-blocking check so existing board posts stream immediately
    void this.pollOnce().catch(() => {})
  }

  async flush(): Promise<SwarmBoardRelayPollResult> {
    if (this.pollInFlight) {
      await this.pollInFlight.catch(() => {})
    }
    return this.executePoll({ forceEmit: true })
  }

  async stop(): Promise<SwarmBoardRelayStats> {
    if (this.timer) {
      clearInterval(this.timer)
      this.timer = null
    }
    if (!this.stopped) {
      await this.flush().catch(() => {})
      this.stopped = true
    }
    return this.getStats()
  }

  async pollOnce(options: { forceEmit?: boolean } = {}): Promise<SwarmBoardRelayPollResult> {
    if (this.pollInFlight) {
      return this.pollInFlight
    }
    const task = this.executePoll(options).finally(() => {
      if (this.pollInFlight === task) {
        this.pollInFlight = null
      }
    })
    this.pollInFlight = task
    return task
  }

  private async executePoll(options: { forceEmit?: boolean } = {}): Promise<SwarmBoardRelayPollResult> {
    const [swarmJson, planJson, membersJson, boardRead] = await Promise.all([
      readJsonFileSoft<RawSwarmJson>(path.join(this.swarmDir, 'swarm.json')),
      readJsonFileSoft<RawPlanJson>(path.join(this.swarmDir, 'plan.json')),
      readJsonFileSoft<RawMembersJson>(path.join(this.swarmDir, 'members.json')),
      readIncrementalBoardLines(this.swarmDir, this.boardCursor, Boolean(options.forceEmit)),
    ])

    const foundSwarmDir = Boolean(swarmJson || planJson || membersJson || boardRead.foundFile)
    if (!foundSwarmDir) {
      return {
        foundSwarmDir: false,
        newPostsParsed: 0,
        postsEmitted: 0,
        snapshotEmitted: false,
        lastSeq: this.lastSeq,
        byteOffset: this.boardCursor.byteOffset,
      }
    }

    const swarmId =
      typeof swarmJson?.swarm_id === 'string' && swarmJson.swarm_id.trim()
        ? swarmJson.swarm_id.trim()
        : this.conversationId
    if (!this.swarmStartedAtIso) {
      this.swarmStartedAtIso = swarmJson?.created_at
        ? normalizeTimestampIso(swarmJson.created_at, this.now())
        : new Date(this.now()).toISOString()
    }

    // First pass: detect any newly completed agents & latest post timestamps so roster reflects them immediately
    for (const entry of boardRead.entries) {
      const seq = typeof entry.seq === 'number' && Number.isInteger(entry.seq) ? entry.seq : 0
      if (seq <= this.lastSeq) continue
      const fromAgent = typeof entry.agent === 'string' ? entry.agent.trim() : ''
      const rawText = typeof entry.text === 'string' ? entry.text : ''
      if (fromAgent) {
        const lowerAgent = fromAgent.toLowerCase()
        if (/(?:^|\s)\[done\]/i.test(rawText)) {
          this.doneAgents.add(lowerAgent)
        }
        if (lowerAgent !== 'monitor') {
          this.memberLastPostAt.set(lowerAgent, normalizeTimestampIso(entry.time, this.now()))
        }
      }
    }

    const rosterSnapshot = parseSwarmRoster(
      membersJson,
      planJson,
      this.doneAgents,
      this.specialists,
      this.memberLastPostAt,
    )
    const { goalTitle, goalLine, threads: threadsSnapshot } = parseSwarmThreads(
      planJson,
      rosterSnapshot,
      this.doneAgents,
      { secrets: this.secrets, specialists: this.specialists },
    )

    let newPostsParsed = 0
    for (const entry of boardRead.entries) {
      const seq = typeof entry.seq === 'number' && Number.isInteger(entry.seq) ? entry.seq : 0
      if (seq <= this.lastSeq) continue
      this.lastSeq = seq

      const fromAgent = typeof entry.agent === 'string' ? entry.agent.trim() : ''
      const rawText = typeof entry.text === 'string' ? entry.text : ''
      if (!fromAgent || !rawText.trim()) continue
      // Skip internal stall-monitor pings & monitor brief setup noise
      if (fromAgent.toLowerCase() === 'monitor') continue
      if (entry.kind === 'brief' && /^@monitor\b/i.test(rawText.trim())) {
        continue
      }

      if (/\[stall\]/i.test(rawText)) {
        this.stallPostSeqs.add(seq)
      }

      const toAgents = extractSwarmMentions(rawText, fromAgent)
      const toLabels = toAgents.map((a) => formatSwarmAgentLabel(a, this.specialists))
      const fromLabel = formatSwarmAgentLabel(fromAgent, this.specialists)
      const tag = classifySwarmPostTag(rawText, entry.kind, toAgents)
      const summary = sanitizeSwarmPostText(rawText, {
        maxChars: this.maxSummaryChars,
        secrets: this.secrets,
        specialists: this.specialists,
        kind: entry.kind,
        tag,
        toLabels,
      })
      if (!summary) continue

      const post: SwarmBoardPost = {
        seq,
        fromAgent,
        fromLabel,
        toAgents,
        toLabels,
        tag,
        summary,
        timestamp: normalizeTimestampIso(entry.time, this.now()),
        rosterSnapshot,
        threadsSnapshot,
      }
      this.pendingPosts.push(post)
      this.recentPosts.push(post)
      if (this.recentPosts.length > 30) {
        this.recentPosts.splice(0, this.recentPosts.length - 30)
      }
      newPostsParsed += 1
    }

    // Keep pending queue bounded so a huge burst never overflows memory or budget
    if (this.pendingPosts.length > this.maxPostsPerPoll * 3) {
      const dropped = this.pendingPosts.splice(0, this.pendingPosts.length - this.maxPostsPerPoll * 2)
      this.postsSuppressed += dropped.length
    }

    const nowMs = this.now()
    const nowIso = new Date(nowMs).toISOString()
    const swarmTitle =
      (membersJson?.title
        ? sanitizeSwarmPostText(membersJson.title, {
            maxChars: 80,
            secrets: this.secrets,
            specialists: this.specialists,
          })
        : '') || goalTitle
    const livePayload = buildSwarmBoardLivePayload({
      swarmId,
      title: swarmTitle,
      postCount: this.lastSeq,
      threads: threadsSnapshot,
      roster: rosterSnapshot,
      posts: this.recentPosts.map((p) => ({
        ...p,
        isStall: this.stallPostSeqs.has(p.seq),
      })),
      knownFileNames: this.knownFileNames,
      nowMs,
    })

    const activeCount = rosterSnapshot.filter((m) => m.state === 'working').length
    const snapshot: SwarmBoardSnapshot = {
      swarmId,
      goalTitle,
      ...(goalLine ? { goalLine } : {}),
      mode: this.collaborationMode,
      activeCount,
      totalCount: rosterSnapshot.length,
      rosterSnapshot,
      threadsSnapshot,
      latestPostSeq: this.lastSeq,
      postCount: livePayload.postCount,
      completedFolded: livePayload.completedFolded,
      livePayload,
      updatedAt: nowIso,
    }
    this.latestSnapshot = snapshot

    const snapshotDigest = stableHash(
      JSON.stringify({
        goalTitle: snapshot.goalTitle,
        goalLine: snapshot.goalLine ?? '',
        roster: snapshot.rosterSnapshot,
        threads: snapshot.threadsSnapshot,
        postCount: livePayload.postCount,
        completedFolded: livePayload.completedFolded,
      }),
    )
    const snapshotChanged = snapshotDigest !== this.lastSnapshotHash

    // Check throttle window (always bypass when forceEmit is requested on flush/stop)
    const canEmitNow =
      Boolean(options.forceEmit) ||
      this.lastEmitAtMs === 0 ||
      nowMs - this.lastEmitAtMs >= this.minEmitIntervalMs

    let postsEmitted = 0
    let snapshotEmitted = false

    if (canEmitNow && (this.pendingPosts.length > 0 || snapshotChanged)) {
      const batch = this.pendingPosts.splice(0, this.maxPostsPerPoll)
      for (const post of batch) {
        const emitted = await this.emitBoardEvent({
          kind: 'swarm_board_post',
          projectId: this.projectId,
          swarmId,
          collaborationMode: this.collaborationMode,
          post,
        })
        if (emitted) {
          postsEmitted += 1
          this.postsEmitted += 1
        } else {
          this.postsSuppressed += 1
        }
      }

      if (snapshotChanged && (rosterSnapshot.length > 0 || threadsSnapshot.length > 0)) {
        const emittedSnap = await this.emitBoardEvent({
          kind: 'swarm_board_snapshot',
          projectId: this.projectId,
          swarmId,
          collaborationMode: this.collaborationMode,
          snapshot,
        })
        if (emittedSnap) {
          snapshotEmitted = true
          this.snapshotsEmitted += 1
          this.lastSnapshotHash = snapshotDigest
          const coordModel =
            rosterSnapshot.find((m) => m.name === 'coordinator')?.model ?? this.coordinatorModel
          this.bgTracker.recordSwarmLivePayload(livePayload, {
            startedAt: this.swarmStartedAtIso ?? nowIso,
            updatedAt: nowIso,
            coordinatorModel: coordModel,
          })
          const bgEvent = this.bgTracker.buildEventIfChanged(
            this.projectId,
            this.turnKey,
            nowIso,
          )
          if (bgEvent) {
            await this.emitBoardEvent(bgEvent)
          }
        }
      }

      if (postsEmitted > 0 || snapshotEmitted) {
        this.lastEmitAtMs = nowMs
      }
    }

    return {
      foundSwarmDir: true,
      newPostsParsed,
      postsEmitted,
      snapshotEmitted,
      lastSeq: this.lastSeq,
      byteOffset: this.boardCursor.byteOffset,
    }
  }

  private emitBoardEvent(event: SwarmBoardRelayEvent): Promise<boolean> {
    return dispatchSwarmBoardEvent(event, {
      projectId: this.projectId,
      client: this.client,
      cliStreamProfile: this.cliStreamProfile,
      turnBudget: this.turnBudget,
      emitProtocolEvents: this.emitProtocolEvents,
      secrets: this.secrets,
      knownFileNames: this.knownFileNames,
      stallPostSeqs: this.stallPostSeqs,
      latestGoalTitle: this.latestSnapshot?.goalTitle,
      now: this.now,
      nextProtocolSnapshotSeq: () => ++this.protocolSnapshotSeq,
      onLog: this.onLog,
    })
  }
}
