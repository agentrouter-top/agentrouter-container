// Autonomous L1 -> L2 Session Rotation (Proactive Bloat Protection & Reactive Resume Fallback)
// for `agent-bridge watch`. Keeps foreground customer dialogue 100% continuous with ZERO user-facing
// refusals or hard turn caps by transparently rotating bloated/broken CLI sessions into fresh
// L2-seeded conversations.
import { stat } from 'node:fs/promises'
import type {
  HandoffContextResponse,
  HandoffRecentTurn,
  HandoffSpaceFileItem,
  Project,
  ProjectEvent,
} from '@agentrouter-top/container-protocol'
import { redactSecrets } from '../edge-filter.ts'
import { getAgyTranscriptPath, isSafeConversationId } from '../subagent-tree.ts'
import type { WatchDaemonContext } from './daemon-context.ts'
import { updateWatchStateAtomic } from './profile-lease-runtime.ts'
import { buildCompactedHandoffMemory } from './slash-isolation.ts'
import { fetchAllEventsAfter } from './state.ts'
import {
  type ActiveSessionMetrics,
  type ArchivedSessionRecord,
  type ProjectWatchState,
  type PromptSyncResult,
  type RunnerTurnResult,
  type WatchConfig,
  type WatchLane,
} from './types.ts'
import { detectRateLimit429InText } from './worker-quota-probe.ts'

export const DEFAULT_SESSION_AUTO_HANDOFF_ENABLED = true
export const DEFAULT_SESSION_MAX_TURNS = 40
export const DEFAULT_SESSION_MAX_BYTES_IN = 2 * 1024 * 1024 // 2 MiB cumulative per-session input/traffic bytes
export const DEFAULT_SESSION_MAX_TRANSCRIPT_BYTES = 16 * 1024 * 1024 // 16 MiB on-disk agy transcript.jsonl
export const DEFAULT_SESSION_MAX_TURN_INPUT_BYTES = 512 * 1024 // 512 KiB single-turn incoming delta on warm session
export const MAX_ARCHIVED_SESSION_RECORDS = 20
export const AUTO_HANDOFF_RECENT_TURNS_LIMIT = 8
const MAX_RECENT_TURN_CHARS = 1_200

export interface ResolvedSessionAutoHandoffConfig {
  enabled: boolean
  maxTurns: number
  maxBytesIn: number
  maxTranscriptBytes: number
  maxTurnInputBytes: number
}

export interface SessionBloatMetrics {
  sessionTurnCount: number
  sessionBytesIn: number
  transcriptBytes: number
  turnInputBytes: number
}

export interface ProactiveRotationEvaluation {
  shouldRotate: boolean
  reason: string | null
  metrics: SessionBloatMetrics
}

export interface ActiveSessionRotationContext {
  trigger: 'proactive' | 'reactive'
  reason: string
  previousConversationId: string
  rotatedAt: string
  metrics: SessionBloatMetrics
  handoffContext: HandoffContextResponse
  archivedRecord: ArchivedSessionRecord
}

function parseOptionalBoolEnv(raw: string | undefined, fallback: boolean): boolean {
  if (raw === undefined || raw.trim() === '') return fallback
  const v = raw.trim().toLowerCase()
  if (v === '1' || v === 'true' || v === 'yes' || v === 'on') return true
  if (v === '0' || v === 'false' || v === 'no' || v === 'off') return false
  return fallback
}

function parseNonNegIntOrDefault(
  explicit: number | undefined,
  envRaw: string | undefined,
  fallback: number,
): number {
  if (typeof explicit === 'number' && Number.isFinite(explicit) && explicit >= 0) {
    return Math.floor(explicit)
  }
  if (envRaw !== undefined && envRaw.trim() !== '') {
    const parsed = Number(envRaw.trim())
    if (Number.isFinite(parsed) && parsed >= 0) {
      return Math.floor(parsed)
    }
  }
  return fallback
}

export function resolveSessionAutoHandoffConfig(
  config: Pick<
    WatchConfig,
    | 'sessionAutoHandoffEnabled'
    | 'sessionMaxTurns'
    | 'sessionMaxBytesIn'
    | 'sessionMaxTranscriptBytes'
    | 'sessionMaxTurnInputBytes'
  >,
  env: Record<string, string | undefined> = process.env,
): ResolvedSessionAutoHandoffConfig {
  const enabled =
    config.sessionAutoHandoffEnabled !== undefined
      ? Boolean(config.sessionAutoHandoffEnabled)
      : parseOptionalBoolEnv(env.AR_WATCH_AUTO_HANDOFF, DEFAULT_SESSION_AUTO_HANDOFF_ENABLED)

  return {
    enabled,
    maxTurns: parseNonNegIntOrDefault(
      config.sessionMaxTurns,
      env.AR_WATCH_SESSION_MAX_TURNS,
      DEFAULT_SESSION_MAX_TURNS,
    ),
    maxBytesIn: parseNonNegIntOrDefault(
      config.sessionMaxBytesIn,
      env.AR_WATCH_SESSION_MAX_BYTES_IN,
      DEFAULT_SESSION_MAX_BYTES_IN,
    ),
    maxTranscriptBytes: parseNonNegIntOrDefault(
      config.sessionMaxTranscriptBytes,
      env.AR_WATCH_SESSION_MAX_TRANSCRIPT_BYTES,
      DEFAULT_SESSION_MAX_TRANSCRIPT_BYTES,
    ),
    maxTurnInputBytes: parseNonNegIntOrDefault(
      config.sessionMaxTurnInputBytes,
      env.AR_WATCH_SESSION_MAX_TURN_INPUT_BYTES,
      DEFAULT_SESSION_MAX_TURN_INPUT_BYTES,
    ),
  }
}

export async function readAgyTranscriptBytesSafe(
  conversationId: string | null | undefined,
  env: Record<string, string | undefined> = process.env,
): Promise<number> {
  if (!conversationId || !isSafeConversationId(conversationId)) return 0
  try {
    const info = await stat(getAgyTranscriptPath(conversationId, env))
    return info.isFile() && Number.isFinite(info.size) && info.size > 0 ? Math.floor(info.size) : 0
  } catch {
    return 0
  }
}

export function estimateTurnInputBytes(
  newCustomerEvents: readonly ProjectEvent[],
  syncResult?: Pick<PromptSyncResult, 'downloaded'> | null,
): number {
  let bytes = 0
  for (const evt of newCustomerEvents) {
    try {
      bytes += Buffer.byteLength(JSON.stringify(evt.payload), 'utf8')
    } catch {
      // ignore unserializable fallback
    }
  }
  for (const file of syncResult?.downloaded ?? []) {
    if (typeof file.bytes === 'number' && Number.isFinite(file.bytes) && file.bytes > 0) {
      bytes += Math.floor(file.bytes)
    }
  }
  return bytes
}

export function computeSessionBloatMetrics(params: {
  state: ProjectWatchState
  project: Project
  currentConversationId: string
  transcriptBytes: number
  turnInputBytes: number
}): SessionBloatMetrics {
  const { state, project, currentConversationId, transcriptBytes, turnInputBytes } = params
  const matchingActive =
    state.activeSession && state.activeSession.conversationId === currentConversationId
      ? state.activeSession
      : null

  // Legacy pre-upgrade watch-state files have no `activeSession` yet; since sessions never rotated
  // before, `state.turnCount` and `trafficBaseline=0` accurately reflect accumulated session load.
  const sessionTurnCount = matchingActive ? matchingActive.turnCount : Math.max(0, state.turnCount)
  const promptBytesIn = matchingActive ? matchingActive.promptBytesIn : 0
  const trafficBaseline = matchingActive ? matchingActive.trafficBaselineBytesIn : 0
  const projectTrafficBytesIn = Math.max(0, Math.floor(project.usageSummary?.trafficBytesIn ?? 0))
  const trafficDeltaBytes = Math.max(0, projectTrafficBytesIn - trafficBaseline)
  const sessionBytesIn = Math.max(promptBytesIn, trafficDeltaBytes)

  return {
    sessionTurnCount,
    sessionBytesIn,
    transcriptBytes: Math.max(0, Math.floor(transcriptBytes)),
    turnInputBytes: Math.max(0, Math.floor(turnInputBytes)),
  }
}

export async function evaluateProactiveSessionRotation(params: {
  config: WatchConfig
  state: ProjectWatchState
  project: Project
  currentConversationId: string | null
  newCustomerEvents: readonly ProjectEvent[]
  syncResult?: Pick<PromptSyncResult, 'downloaded'> | null
  env?: Record<string, string | undefined>
}): Promise<ProactiveRotationEvaluation> {
  const zeroMetrics: SessionBloatMetrics = {
    sessionTurnCount: 0,
    sessionBytesIn: 0,
    transcriptBytes: 0,
    turnInputBytes: 0,
  }
  const cfg = resolveSessionAutoHandoffConfig(params.config, params.env)
  if (!cfg.enabled || !params.currentConversationId) {
    return { shouldRotate: false, reason: null, metrics: zeroMetrics }
  }

  const transcriptBytes =
    params.config.runner === 'agy'
      ? await readAgyTranscriptBytesSafe(params.currentConversationId, params.env)
      : 0
  const turnInputBytes = estimateTurnInputBytes(params.newCustomerEvents, params.syncResult)
  const metrics = computeSessionBloatMetrics({
    state: params.state,
    project: params.project,
    currentConversationId: params.currentConversationId,
    transcriptBytes,
    turnInputBytes,
  })

  if (cfg.maxTranscriptBytes > 0 && metrics.transcriptBytes >= cfg.maxTranscriptBytes) {
    return { shouldRotate: true, reason: 'transcript_bytes_threshold', metrics }
  }
  if (cfg.maxBytesIn > 0 && metrics.sessionBytesIn >= cfg.maxBytesIn) {
    return { shouldRotate: true, reason: 'session_bytes_in_threshold', metrics }
  }
  if (cfg.maxTurns > 0 && metrics.sessionTurnCount >= cfg.maxTurns) {
    return { shouldRotate: true, reason: 'session_turn_count_threshold', metrics }
  }
  if (
    cfg.maxTurnInputBytes > 0 &&
    metrics.sessionTurnCount >= 1 &&
    metrics.turnInputBytes >= cfg.maxTurnInputBytes
  ) {
    return { shouldRotate: true, reason: 'single_turn_input_bytes_threshold', metrics }
  }

  return { shouldRotate: false, reason: null, metrics }
}

const CONTEXT_OVERFLOW_RE =
  /context[_ -]?(?:length|window|limit)|max(?:imum)?\s+(?:context|token|input)|prompt\s+(?:is\s+)?too\s+long|input\s+(?:is\s+)?too\s+long|too\s+many\s+tokens|token\s+limit\s+exceeded|payload\s+too\s+large|request\s+too\s+large|exceeds\s+(?:the\s+)?(?:max|context|token)|\b413\b/i

const RESUME_SESSION_FAILURE_RE =
  /(?:conversation|session|thread|transcript)\s+(?:not\s+found|missing|corrupt(?:ed)?|invalid|expired|archived|too\s+large)|(?:failed|unable|cannot|could\s+not)\s+(?:to\s+)?(?:resume|load|restore|reopen)\s+(?:conversation|session)|--(?:resume|conversation)\b[^\n]*(?:failed|error|invalid)|warm\s+frontdesk\s+(?:exited\s+unexpectedly|stdin\s+write\s+failed)/i

const NON_ROTATABLE_ERROR_RE =
  /failed\s+to\s+spawn\s+runner|enoent|\b401\b|\b403\b|unauthorized|invalid\s+api\s+key|authentication\s+failed/i

/**
 * Classifies whether a failed resumed CLI turn should trigger a one-shot reactive cold-handoff retry
 * on a fresh session. Excludes rate limits (429), auth/spawn errors, and generic transient errors.
 */
export function classifyReactiveSessionFailure(result: RunnerTurnResult): string | null {
  const combined = `${result.errorMessage ?? ''}\n${result.stderrSummary ?? ''}`.trim()
  if (detectRateLimit429InText(combined).is429) {
    return null
  }
  if (combined && NON_ROTATABLE_ERROR_RE.test(combined)) {
    return null
  }
  if (result.timedOut) {
    return 'resume_timeout'
  }
  if (combined && CONTEXT_OVERFLOW_RE.test(combined)) {
    return 'resume_context_overflow'
  }
  if (combined && RESUME_SESSION_FAILURE_RE.test(combined)) {
    return 'resume_session_failed'
  }
  return null
}

function summarizeEventToRecentTurn(
  evt: ProjectEvent,
  secretsToRedact: readonly string[],
): HandoffRecentTurn | null {
  const p = evt.payload
  if (evt.actor.role === 'customer') {
    if (p.kind === 'text') {
      const clean = redactSecrets(p.body.trim(), secretsToRedact)
      if (!clean || /^\/(?:compact|clear)(?:\s|$)/i.test(clean)) return null
      const attPart =
        p.attachments.length > 0
          ? ` [附件: ${p.attachments.map((a) => a.filename).slice(0, 5).join(', ')}]`
          : ''
      return {
        seq: evt.seq,
        role: 'customer',
        kind: 'text',
        summary: `${clean}${attPart}`.slice(0, MAX_RECENT_TURN_CHARS),
        createdAt: evt.createdAt,
      }
    }
    if (p.kind === 'card_response') {
      const detail = p.comment ? `: ${redactSecrets(p.comment, secretsToRedact)}` : ''
      return {
        seq: evt.seq,
        role: 'customer',
        kind: 'card_response',
        summary: `Card ${p.cardType} -> ${p.action}${detail}`.slice(0, MAX_RECENT_TURN_CHARS),
        createdAt: evt.createdAt,
      }
    }
    if (p.kind === 'annotation_batch') {
      return {
        seq: evt.seq,
        role: 'customer',
        kind: 'annotation_batch',
        summary: redactSecrets(
          p.summary || `Submitted ${p.annotationIds.length} annotation(s)`,
          secretsToRedact,
        ).slice(0, MAX_RECENT_TURN_CHARS),
        createdAt: evt.createdAt,
      }
    }
    return null
  }

  if (evt.actor.role === 'agent') {
    if (p.kind === 'text') {
      const clean = redactSecrets(p.body.trim(), secretsToRedact)
      if (!clean) return null
      return {
        seq: evt.seq,
        role: 'assistant',
        kind: 'text',
        summary: clean.slice(0, MAX_RECENT_TURN_CHARS),
        createdAt: evt.createdAt,
      }
    }
    if (p.kind === 'card') {
      const title = redactSecrets(p.card.title, secretsToRedact)
      return {
        seq: evt.seq,
        role: 'assistant',
        kind: p.card.type,
        summary: `[${p.card.type}] ${title}`.slice(0, MAX_RECENT_TURN_CHARS),
        createdAt: evt.createdAt,
      }
    }
  }
  return null
}

function buildFallbackSpaceManifest(syncResult?: PromptSyncResult | null): HandoffSpaceFileItem[] {
  if (!syncResult) return []
  const items: HandoffSpaceFileItem[] = []
  const seen = new Set<string>()
  for (const f of [...syncResult.downloaded, ...syncResult.skipped]) {
    if (seen.has(f.fileId)) continue
    seen.add(f.fileId)
    const filename = f.remotePath.split('/').pop() || f.remotePath
    if (filename.startsWith('.ar-')) continue
    if (f.area !== 'inputs' && f.area !== 'working' && f.area !== 'deliverables') continue
    items.push({
      fileId: f.fileId,
      area: f.area,
      path: f.remotePath,
      filename,
      bytes: f.bytes,
      version: null,
    })
    if (items.length >= 20) break
  }
  return items
}

export function upsertArchivedSessionRecord(
  existing: readonly ArchivedSessionRecord[] | undefined,
  record: ArchivedSessionRecord,
): ArchivedSessionRecord[] {
  const map = new Map<string, ArchivedSessionRecord>()
  for (const item of existing ?? []) {
    map.set(`${item.conversationId}|${item.rotatedAt}`, item)
  }
  const key = `${record.conversationId}|${record.rotatedAt}`
  const prev = map.get(key)
  map.set(key, {
    ...(prev ?? record),
    ...record,
    replacedByConversationId:
      record.replacedByConversationId ?? prev?.replacedByConversationId ?? null,
  })
  const sorted = [...map.values()].sort((a, b) => a.rotatedAt.localeCompare(b.rotatedAt))
  return sorted.length > MAX_ARCHIVED_SESSION_RECORDS
    ? sorted.slice(sorted.length - MAX_ARCHIVED_SESSION_RECORDS)
    : sorted
}

export function computeNextActiveSessionMetrics(params: {
  existing: ActiveSessionMetrics | null | undefined
  previousConversationId?: string | null
  priorProjectTurnCount?: number
  nextConversationId: string | null
  turnPromptAndResponseBytes: number
  projectTrafficBytesIn: number
  wasReset: boolean
  nowIso: string
}): ActiveSessionMetrics | null {
  const {
    existing,
    previousConversationId,
    priorProjectTurnCount,
    nextConversationId,
    turnPromptAndResponseBytes,
    projectTrafficBytesIn,
    wasReset,
    nowIso,
  } = params
  if (!nextConversationId) return null
  const safeTurnBytes = Math.max(0, Math.floor(turnPromptAndResponseBytes))
  const safeTraffic = Math.max(0, Math.floor(projectTrafficBytesIn))

  if (!wasReset && existing && existing.conversationId === nextConversationId) {
    return {
      conversationId: nextConversationId,
      startedAt: existing.startedAt,
      turnCount: existing.turnCount + 1,
      promptBytesIn: existing.promptBytesIn + safeTurnBytes,
      trafficBaselineBytesIn: existing.trafficBaselineBytesIn,
    }
  }

  // Inherit pre-upgrade legacy session metrics when resuming an existing conversationId that
  // predated `activeSession` tracking so a 39-turn legacy session does not reset back to 1.
  if (
    !wasReset &&
    !existing &&
    previousConversationId &&
    previousConversationId === nextConversationId &&
    typeof priorProjectTurnCount === 'number' &&
    priorProjectTurnCount > 0
  ) {
    return {
      conversationId: nextConversationId,
      startedAt: nowIso,
      turnCount: Math.floor(priorProjectTurnCount) + 1,
      promptBytesIn: safeTurnBytes,
      trafficBaselineBytesIn: 0,
    }
  }

  return {
    conversationId: nextConversationId,
    startedAt: nowIso,
    turnCount: 1,
    promptBytesIn: safeTurnBytes,
    trafficBaselineBytesIn: safeTraffic,
  }
}

/**
 * Executes an L1 -> L2 cold-handoff rotation before (proactive) or during retry (reactive):
 *  1. Closes any warm CLI process bound to the bloated/broken session.
 *  2. Loads server L2 handoff context + recent prior customer/assistant turns (so dialogue never loses thread).
 *  3. Persists refreshed compacted L2 summary with `bumpSessionEpoch: true` (fail-open).
 *  4. Clears active `conversationId` in `.ar-watch-state.json` and appends an archived session entry
 *     while keeping `transcriptCursors[oldId]` intact for usage billing.
 */
export async function prepareAutoSessionRotation(
  ctx: WatchDaemonContext,
  args: {
    project: Project
    state: ProjectWatchState
    lane: WatchLane
    previousConversationId: string
    priorHandledSeq: number
    targetSeq: number
    newCustomerEvents: readonly ProjectEvent[]
    syncResult?: PromptSyncResult | null
    trigger: 'proactive' | 'reactive'
    reason: string
    metrics: SessionBloatMetrics
  },
): Promise<ActiveSessionRotationContext> {
  const {
    project,
    state,
    lane,
    previousConversationId,
    priorHandledSeq,
    targetSeq,
    newCustomerEvents,
    syncResult,
    trigger,
    reason,
    metrics,
  } = args

  // 1. Close any persistent warm `agy` process bound to the bloated/broken conversation
  ctx.warmFrontdeskPool.closeProject(project.id)

  // 2. Fetch authoritative server L2 handoff context + recent prior timeline exchanges in parallel
  const newSeqSet = new Set(newCustomerEvents.map((e) => e.seq))
  const fetchAfterSeq = Math.max(0, priorHandledSeq - 40)
  const [serverHandoff, fetchedRecentEvents] = await Promise.all([
    typeof ctx.client.getHandoffContext === 'function'
      ? ctx.client.getHandoffContext(project.id).catch(() => null)
      : Promise.resolve(null),
    typeof ctx.client.getEvents === 'function' && priorHandledSeq > 0
      ? fetchAllEventsAfter(ctx.client, project.id, fetchAfterSeq).catch(() => [] as ProjectEvent[])
      : Promise.resolve([] as ProjectEvent[]),
  ])

  const allPriorEvents = fetchedRecentEvents.filter(
    (evt) => !newSeqSet.has(evt.seq) && (priorHandledSeq <= 0 || evt.seq <= priorHandledSeq),
  )

  // Strictly honor any `/clear` boundary so cleared pre-reset history is NEVER resurrected into L2!
  let lastClearSeq = 0
  for (const evt of allPriorEvents) {
    if (evt.payload.kind !== 'text') continue
    const meta =
      evt.payload.meta && typeof evt.payload.meta === 'object'
        ? (evt.payload.meta as Record<string, unknown>)
        : null
    const isCustomerClear =
      evt.actor.role === 'customer' && /^\/clear(?:\s|$)/i.test(evt.payload.body.trim())
    const isAgentClearConfirm =
      evt.actor.role === 'agent' && meta?.slashCommandResult === 'clear'
    if (isCustomerClear || isAgentClearConfirm) {
      lastClearSeq = Math.max(lastClearSeq, evt.seq)
    }
  }

  const priorEvents =
    lastClearSeq > 0 ? allPriorEvents.filter((evt) => evt.seq > lastClearSeq) : allPriorEvents

  const recentTurnsFromEvents: HandoffRecentTurn[] = []
  for (const evt of priorEvents) {
    const turn = summarizeEventToRecentTurn(evt, ctx.secretsToRedact)
    if (turn) recentTurnsFromEvents.push(turn)
  }

  const serverPriorTurns = (serverHandoff?.recentTurns ?? []).filter(
    (t) =>
      !newSeqSet.has(t.seq) &&
      (priorHandledSeq <= 0 || t.seq <= priorHandledSeq) &&
      (lastClearSeq <= 0 || t.seq > lastClearSeq),
  )
  const recentTurns = (
    recentTurnsFromEvents.length > 0 ? recentTurnsFromEvents : serverPriorTurns
  ).slice(-AUTO_HANDOFF_RECENT_TURNS_LIMIT)

  const handoffForSummary =
    serverHandoff && (lastClearSeq <= 0 || serverHandoff.handoffSummarySeq > lastClearSeq)
      ? serverHandoff
      : null
  const compactedSummary = buildCompactedHandoffMemory({
    project:
      lastClearSeq > 0 && (project.handoffSummarySeq ?? 0) <= lastClearSeq
        ? { ...project, handoffSummary: null }
        : project,
    handoffContext: handoffForSummary,
    recentEvents: priorEvents.length > 0 ? priorEvents : undefined,
    secretsToRedact: ctx.secretsToRedact,
  })

  const summarySeq = Math.max(
    priorHandledSeq,
    serverHandoff?.handoffSummarySeq ?? 0,
    project.handoffSummarySeq ?? 0,
  )

  let nextSessionEpoch = (serverHandoff?.sessionEpoch ?? project.sessionEpoch ?? 1) + 1
  if (typeof ctx.client.updateHandoffSummary === 'function' && summarySeq >= 0) {
    const updated = await ctx.client
      .updateHandoffSummary(project.id, {
        handoffSummary: compactedSummary,
        handoffSummarySeq: summarySeq,
        bumpSessionEpoch: true,
        ...(ctx.rt.draining || ctx.rt.stopping ? {} : { preferredExecutorId: ctx.executorId }),
      })
      .catch(() => null)
    if (updated?.sessionEpoch) {
      nextSessionEpoch = updated.sessionEpoch
    }
  }

  const spaceManifest =
    serverHandoff && serverHandoff.spaceManifest.length > 0
      ? serverHandoff.spaceManifest
      : buildFallbackSpaceManifest(syncResult)

  const handoffContext: HandoffContextResponse = {
    projectId: project.id,
    sessionEpoch: nextSessionEpoch,
    preferredExecutorId: serverHandoff?.preferredExecutorId ?? ctx.executorId,
    handoffSummary: compactedSummary,
    handoffSummarySeq: summarySeq,
    recentTurns,
    spaceManifest,
    unresolvedAnnotations: serverHandoff?.unresolvedAnnotations ?? [],
    ...(serverHandoff?.userMemory ? { userMemory: serverHandoff.userMemory } : {}),
  }

  const rotatedAt = new Date().toISOString()
  const archivedRecord: ArchivedSessionRecord = {
    conversationId: previousConversationId,
    replacedByConversationId: null,
    lane,
    trigger,
    reason,
    rotatedAt,
    sessionTurnCount: metrics.sessionTurnCount,
    sessionBytesIn: metrics.sessionBytesIn,
    transcriptBytes: metrics.transcriptBytes,
  }

  // 3. Clear old conversationId & prompt-cache fingerprints while preserving `transcriptCursors[oldId]`
  await updateWatchStateAtomic(
    ctx,
    project.id,
    (cur) => ({
      ...cur,
      conversationId: null,
      frontdeskConversationId: null,
      activeSession: null,
      archivedSessions: upsertArchivedSessionRecord(cur.archivedSessions, archivedRecord),
      lastIndexedFilesSignature: null,
      lastInjectedUserMemorySha256: null,
      lastInjectedSpacesIndexVersion: null,
      initialized: true,
    }),
    state,
    { resetConversation: true },
  )

  ctx.log('INFO', 'session_auto_handoff_triggered', {
    projectId: project.id,
    lane,
    trigger,
    reason,
    previousConversationId,
    sessionEpoch: nextSessionEpoch,
    sessionTurnCount: metrics.sessionTurnCount,
    sessionBytesIn: metrics.sessionBytesIn,
    transcriptBytes: metrics.transcriptBytes,
    turnInputBytes: metrics.turnInputBytes,
    recentTurnsCarried: recentTurns.length,
    summaryChars: compactedSummary.length,
    targetSeq,
  })

  return {
    trigger,
    reason,
    previousConversationId,
    rotatedAt,
    metrics,
    handoffContext,
    archivedRecord,
  }
}

/**
 * Records the completed `previousConversationId -> newConversationId` transition cleanly into
 * structured Watch runtime logs and non-intrusive project timeline metadata (`coordinator_receipt`).
 */
export async function recordCompletedSessionRotation(
  ctx: WatchDaemonContext,
  args: {
    projectId: string
    lane: WatchLane
    targetSeq: number
    rotation: ActiveSessionRotationContext
    newConversationId: string | null
    suppressInternalReplyStage: boolean
  },
): Promise<void> {
  const { projectId, lane, targetSeq, rotation, newConversationId, suppressInternalReplyStage } =
    args

  ctx.log('INFO', 'session_auto_handoff_completed', {
    projectId,
    lane,
    trigger: rotation.trigger,
    reason: rotation.reason,
    previousConversationId: rotation.previousConversationId,
    newConversationId: newConversationId ?? 'none',
    sessionEpoch: rotation.handoffContext.sessionEpoch,
    sessionTurnCount: rotation.metrics.sessionTurnCount,
    sessionBytesIn: rotation.metrics.sessionBytesIn,
    transcriptBytes: rotation.metrics.transcriptBytes,
    targetSeq,
  })

  if (
    suppressInternalReplyStage ||
    ctx.leaseManager.isLeaseFencedOut(projectId) ||
    typeof ctx.client.postEvent !== 'function'
  ) {
    return
  }

  const idemSuffix = `${rotation.previousConversationId.slice(0, 24)}_${targetSeq}`
  await ctx.client
    .postEvent(projectId, {
      idempotencyKey: `session_handoff:${projectId}:${idemSuffix}`.slice(0, 128),
      payload: {
        kind: 'coordinator_receipt',
        stage: 'triaging',
        ...(targetSeq > 0 ? { replyToSeq: targetSeq } : {}),
        summary: '已续接会话记忆，继续为您处理',
        lane: lane === 'single' ? 'frontdesk' : lane,
        meta: {
          kind: 'session_auto_handoff',
          trigger: rotation.trigger,
          reason: rotation.reason,
          previousConversationId: rotation.previousConversationId,
          newConversationId: newConversationId ?? null,
          sessionEpoch: rotation.handoffContext.sessionEpoch,
          sessionTurnCount: rotation.metrics.sessionTurnCount,
          sessionBytesIn: rotation.metrics.sessionBytesIn,
          transcriptBytes: rotation.metrics.transcriptBytes,
          rotatedAt: rotation.rotatedAt,
        },
      },
    })
    .catch(() => {})
}
