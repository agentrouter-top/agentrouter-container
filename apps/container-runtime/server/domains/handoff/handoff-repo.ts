// Breakthrough 7: Two-Layer Conversation Memory (Soft Executor Affinity + Cloud Rolling Handoff Memory).
// Guarantees:
//   1. Soft affinity gives warm executors a bounded grace window (AR_EXECUTOR_AFFINITY_GRACE_MS, default 4000ms)
//      to reclaim follow-up turns and preserve local `--conversation` KV cache.
//   2. Anti-starvation invariant: if preferredExecutorId is null, offline/stale, at capacity, explicitly
//      released, or the grace window has elapsed (or graceMs === 0), ANY healthy executor claims immediately.
//   3. L2 Cloud Handoff Memory strips secrets & local filesystem paths, bounds payload sizes, and
//      refreshes deterministically on completed turns even if an executor skips posting a custom summary.
import type { PoolClient } from 'pg'
import {
  BridgeExecutorHeartbeatRequestSchema,
  UpdateHandoffSummaryRequestSchema,
  type BridgeExecutorHeartbeatResponse,
  type EventPayload,
  type HandoffContextResponse,
  type HandoffRecentTurn,
  type HandoffSpaceFileItem,
  type HandoffUnresolvedAnnotation,
  type Project,
  type SandboxArea,
  type UpdateHandoffSummaryResponse,
} from '@agentrouter-top/container-protocol'
import { withTransaction } from '../../db.ts'
import { HttpError } from '../../errors.ts'
import {
  MAX_USER_MEMORY_PROMPT_BYTES,
  getBoundedOwnerPreferencesForPrompt,
  truncateUtf8ToByteLimit,
} from '../personal-space/preferences-service.ts'
import {
  formatEffectivePersonalizationForPrompt,
  normalizeSpacePersonalization,
  parseGlobalPersonalizationFromMarkdown,
} from '../personal-space/personalization-service.ts'
import { mapProjectEvent, toIso } from '../shared/mappers.ts'
import type {
  ExecutorPresenceInput,
  SoftAffinityCheckResult,
  StoreDomainContext,
} from '../shared/types.ts'

const MAX_RECENT_TURNS = 8
const MAX_SPACE_MANIFEST_FILES = 20
const MAX_UNRESOLVED_ANNOTATIONS = 30
const MAX_TURN_SUMMARY_CHARS = 1_200
const MAX_HANDOFF_SUMMARY_CHARS = 8_000
const MAX_FALLBACK_SUMMARY_CHARS = 2_400

const SECRET_AND_PATH_PATTERNS: ReadonlyArray<{ pattern: RegExp; replacement: string }> = [
  // Scoped tokens, API keys & cloud credentials
  {
    pattern:
      /\b(?:ar_brg|brg|art|whsec|ghp|ghs|gho|ghu|ghr|github_pat|glpat|sk|pk)_[A-Za-z0-9._-]{6,}/g,
    replacement: '[REDACTED_TOKEN]',
  },
  { pattern: /\bAKIA[0-9A-Z]{16}\b/g, replacement: '[REDACTED_TOKEN]' },
  { pattern: /\bsk-[A-Za-z0-9._-]{8,}/g, replacement: '[REDACTED_TOKEN]' },
  { pattern: /\bBearer\s+[A-Za-z0-9._~+/=-]{8,}/gi, replacement: 'Bearer [REDACTED]' },
  {
    pattern: /\beyJ[A-Za-z0-9_-]{8,}\.eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g,
    replacement: '[REDACTED_JWT]',
  },
  { pattern: /\bpostgres(?:ql)?:\/\/[^\s'"`]+/gi, replacement: '[REDACTED_DB_URL]' },
  {
    pattern: /\b[a-z][a-z0-9+.-]*:\/\/[^/\s:@]*:[^/\s@]+@[^\s'"`]+/gi,
    replacement: '[REDACTED_CREDENTIAL_URL]',
  },
  {
    pattern:
      /\b((?:api[_-]?key|bridge[_-]?token|access[_-]?token|auth[_-]?token|secret|password|authorization)\s*[:=]\s*["']?)([^\s"',;]{6,})(["']?)/gi,
    replacement: '$1[REDACTED]$3',
  },
  // Local filesystem paths (file://, Windows drive, Windows UNC, Unix system/home) & hidden watch files
  { pattern: /\bfile:\/\/\/[^\s"'`<>|)]+/gi, replacement: '[LOCAL_PATH]' },
  { pattern: /\\\\[^\s"'`<>|)]+/g, replacement: '[LOCAL_PATH]' },
  { pattern: /\b[A-Za-z]:\\[^\s"'`<>|]+/g, replacement: '[LOCAL_PATH]' },
  { pattern: /\b[A-Za-z]:\/[^\s"'`<>|]+/g, replacement: '[LOCAL_PATH]' },
  {
    pattern: /(^|[\s(`'"])(\/(?:Users|home|root|etc|var|tmp|opt|mnt|proc|data\/sandbox)\/[^\s"'`<>|)]+)/g,
    replacement: '$1[LOCAL_PATH]',
  },
  {
    pattern: /\.ar-(?:watch-state|studio-dispatch(?:es)?|studio-status|studio-notes|qa-verdict|turn-tmp)[^\s"'`)]*/gi,
    replacement: '[INTERNAL_STATE]',
  },
]

export function sanitizeHandoffText(raw: string, maxChars: number = MAX_HANDOFF_SUMMARY_CHARS): string {
  if (!raw) return ''
  let text = String(raw).replace(/\u0000/g, '').trim()
  for (const { pattern, replacement } of SECRET_AND_PATH_PATTERNS) {
    text = text.replace(pattern, replacement)
  }
  text = text.replace(/[ \t]+\n/g, '\n').replace(/\n{3,}/g, '\n\n').trim()
  if (text.length > maxChars) {
    return `${text.slice(0, Math.max(0, maxChars - 1)).trimEnd()}…`
  }
  return text
}

function summarizeCleanEvent(payload: EventPayload, actorRole: string): {
  role: 'customer' | 'assistant' | 'system'
  kind: string
  summary: string
} | null {
  if (actorRole === 'customer') {
    if (payload.kind === 'text') {
      const attPart =
        payload.attachments.length > 0
          ? ` [附件: ${payload.attachments.map((a) => a.filename).slice(0, 5).join(', ')}]`
          : ''
      const body = sanitizeHandoffText(`${payload.body}${attPart}`, MAX_TURN_SUMMARY_CHARS)
      if (!body) return null
      return { role: 'customer', kind: 'text', summary: body }
    }
    if (payload.kind === 'card_response' || payload.kind === 'ui_interaction') {
      const target = payload.kind === 'card_response' ? `Card ${payload.cardType}` : `UI ${payload.componentType}`
      const detail = payload.comment ? `: ${payload.comment}` : ''
      const summary = sanitizeHandoffText(
        `${target} -> ${payload.action}${detail}`,
        MAX_TURN_SUMMARY_CHARS,
      )
      return { role: 'customer', kind: payload.kind, summary }
    }
    if (payload.kind === 'annotation_batch') {
      const summary = sanitizeHandoffText(
        payload.summary || `Submitted ${payload.annotationIds.length} annotation(s)`,
        MAX_TURN_SUMMARY_CHARS,
      )
      return { role: 'customer', kind: 'annotation_batch', summary }
    }
    if (payload.kind === 'annotation') {
      const summary = sanitizeHandoffText(
        `[${payload.presetLabel}] ${payload.comment ?? ''}`.trim(),
        MAX_TURN_SUMMARY_CHARS,
      )
      return { role: 'customer', kind: 'annotation', summary }
    }
    return null
  }

  if (actorRole === 'agent') {
    if (payload.kind === 'text') {
      const body = sanitizeHandoffText(payload.body, MAX_TURN_SUMMARY_CHARS)
      if (!body) return null
      return { role: 'assistant', kind: 'text', summary: body }
    }
    if (payload.kind === 'ui_component') {
      const summary = sanitizeHandoffText(
        [`[${payload.componentType}]`, payload.title, payload.summary].filter(Boolean).join(' '),
        MAX_TURN_SUMMARY_CHARS,
      )
      return { role: 'assistant', kind: payload.kind, summary }
    }
    if (payload.kind === 'card') {
      const title = payload.card.title
      const cardSummary =
        'summary' in payload.card && typeof payload.card.summary === 'string'
          ? payload.card.summary
          : ''
      const filesPart =
        payload.card.type === 'deliverable_bundle'
          ? ` (${payload.card.version}: ${payload.card.files.map((f) => f.filename).slice(0, 5).join(', ')})`
          : ''
      const summary = sanitizeHandoffText(
        `[${payload.card.type}] ${title}${filesPart}${cardSummary ? ` — ${cardSummary}` : ''}`,
        MAX_TURN_SUMMARY_CHARS,
      )
      return { role: 'assistant', kind: payload.card.type, summary }
    }
    if (payload.kind === 'annotation_resolution') {
      const summary = sanitizeHandoffText(
        `Resolved ${payload.annotationIds.length} annotation(s) (${payload.status})${payload.note ? `: ${payload.note}` : ''}`,
        MAX_TURN_SUMMARY_CHARS,
      )
      return { role: 'assistant', kind: 'annotation_resolution', summary }
    }
    return null
  }

  if (actorRole === 'system' && payload.kind === 'signal_received') {
    const summary = sanitizeHandoffText(
      `Signal ${payload.eventType} (${payload.severity}, occurrences=${payload.occurrenceCount})`,
      MAX_TURN_SUMMARY_CHARS,
    )
    return { role: 'system', kind: 'signal_received', summary }
  }

  return null
}

function isInternalHiddenFile(filePath: string, filename: string): boolean {
  if (filename.startsWith('.ar-')) return true
  return filePath.split('/').some((seg) => seg.startsWith('.ar-'))
}

function areaPriority(area: SandboxArea): number {
  if (area === 'deliverables') return 0
  if (area === 'working') return 1
  return 2
}

export function buildDeterministicHandoffSummary(params: {
  projectTitle: string
  projectStatus: string
  recentTurns: HandoffRecentTurn[]
  deliverableNames: string[]
  unresolvedAnnotationCount: number
}): string {
  const lines: string[] = [
    `Project "${sanitizeHandoffText(params.projectTitle, 160)}" (status=${params.projectStatus}).`,
  ]
  const recentSlice = params.recentTurns.slice(-4)
  for (const turn of recentSlice) {
    const label = turn.role === 'customer' ? 'Customer' : turn.role === 'assistant' ? 'Assistant' : 'Signal'
    lines.push(`- [#${turn.seq} ${label}] ${sanitizeHandoffText(turn.summary, 280)}`)
  }
  if (params.deliverableNames.length > 0) {
    lines.push(`- Deliverables: ${params.deliverableNames.slice(0, 6).join(', ')}`)
  }
  if (params.unresolvedAnnotationCount > 0) {
    lines.push(`- Unresolved annotations: ${params.unresolvedAnnotationCount}`)
  }
  return sanitizeHandoffText(lines.join('\n'), MAX_FALLBACK_SUMMARY_CHARS)
}

export class HandoffDomain {
  private readonly ctx: StoreDomainContext

  constructor(ctx: StoreDomainContext) {
    this.ctx = ctx
  }

  async recordExecutorHeartbeat(rawBody: unknown): Promise<BridgeExecutorHeartbeatResponse> {
    const body = BridgeExecutorHeartbeatRequestSchema.parse(rawBody)
    const { rows } = await this.ctx.pool.query(
      `INSERT INTO bridge_executors (
         executor_id, last_seen_at, active_runs, max_concurrent, status,
         pid, runner, bridge_version, updated_at
       ) VALUES ($1, NOW(), $2, $3, $4, $5, $6, $7, NOW())
       ON CONFLICT (executor_id) DO UPDATE SET
         last_seen_at = NOW(),
         active_runs = EXCLUDED.active_runs,
         max_concurrent = EXCLUDED.max_concurrent,
         status = EXCLUDED.status,
         pid = COALESCE(EXCLUDED.pid, bridge_executors.pid),
         runner = COALESCE(EXCLUDED.runner, bridge_executors.runner),
         bridge_version = COALESCE(EXCLUDED.bridge_version, bridge_executors.bridge_version),
         updated_at = NOW()
       RETURNING executor_id, status, active_runs, max_concurrent, pid, runner, bridge_version, last_seen_at`,
      [
        body.executorId,
        body.activeRuns,
        body.maxConcurrent,
        body.status,
        body.pid ?? null,
        body.runner ?? null,
        body.bridgeVersion ?? null,
      ],
    )
    const row = rows[0]!
    if (this.ctx.watchLeases) {
      await withTransaction(this.ctx.pool, async (client) => {
        const mappedStatus =
          body.draining === true
            ? 'draining'
            : body.cooldownUntil && Date.parse(body.cooldownUntil) > Date.now()
              ? 'cooldown'
              : body.status
        await this.ctx.watchLeases!.upsertWorkerPresenceTx(client, {
          workerId: body.executorId,
          agentId: body.executorId,
          status: mappedStatus,
          draining: body.draining ?? body.status === 'draining',
          activeRuns: body.activeRuns,
          maxConcurrent: body.maxConcurrent,
          quotaHeadroomPct: body.quotaHeadroomPct,
          quota5hUsedPct: body.quota5hUsedPct,
          quotaSource: body.quotaSource,
          cooldownUntil: body.cooldownUntil,
          authMode: body.authMode,
          hostOs: body.hostOs,
          capabilities: {
            ...(body.runner ? { runner: body.runner } : {}),
            ...(body.bridgeVersion ? { bridgeVersion: body.bridgeVersion } : {}),
            ...(body.pid ? { pid: body.pid } : {}),
          },
        })
        if (mappedStatus === 'draining') {
          await client.query(
            `UPDATE project_watch_leases
             SET status = 'draining', updated_at = NOW()
             WHERE holder_worker_id = $1 AND status = 'active'`,
            [body.executorId],
          )
        }
      }).catch(() => {})
    }
    return {
      executorId: String(row.executor_id),
      status: row.status as BridgeExecutorHeartbeatResponse['status'],
      activeRuns: Number(row.active_runs ?? 0),
      maxConcurrent: Math.max(1, Number(row.max_concurrent ?? 3)),
      pid: row.pid !== null && row.pid !== undefined ? Number(row.pid) : null,
      runner: row.runner ? String(row.runner) : null,
      bridgeVersion: row.bridge_version ? String(row.bridge_version) : null,
      lastSeenAt: toIso(row.last_seen_at),
    }
  }

  async recordPassiveExecutorPresence(input: ExecutorPresenceInput): Promise<void> {
    const id = input.executorId.trim().slice(0, 128)
    if (!id) return
    const pid =
      input.pid !== undefined && Number.isInteger(input.pid) && input.pid > 0 ? input.pid : null
    try {
      await this.ctx.pool.query(
        `INSERT INTO bridge_executors (
           executor_id, last_seen_at, active_runs, max_concurrent, status, pid, updated_at
         ) VALUES ($1, NOW(), COALESCE($2, 0), COALESCE($3, 3), COALESCE($4, 'online'), $5, NOW())
         ON CONFLICT (executor_id) DO UPDATE SET
           last_seen_at = NOW(),
           active_runs = COALESCE($2, bridge_executors.active_runs),
           max_concurrent = COALESCE($3, bridge_executors.max_concurrent),
           status = COALESCE($4, CASE WHEN bridge_executors.status = 'offline' THEN 'online' ELSE bridge_executors.status END),
           pid = COALESCE($5, bridge_executors.pid),
           updated_at = NOW()`,
        [
          id,
          input.activeRuns !== undefined ? Math.max(0, Math.trunc(input.activeRuns)) : null,
          input.maxConcurrent !== undefined ? Math.max(1, Math.trunc(input.maxConcurrent)) : null,
          input.status ?? null,
          pid,
        ],
      )
    } catch {
      // Fail-open: passive presence updates must never break polling
    }
  }

  async recordExecutorPresenceTx(client: PoolClient, input: ExecutorPresenceInput): Promise<void> {
    const id = input.executorId.trim().slice(0, 128)
    if (!id) return
    const pid =
      input.pid !== undefined && Number.isInteger(input.pid) && input.pid > 0 ? input.pid : null
    await client.query(
      `INSERT INTO bridge_executors (
         executor_id, last_seen_at, active_runs, max_concurrent, status, pid, updated_at
       ) VALUES ($1, NOW(), COALESCE($2, 0), COALESCE($3, 3), COALESCE($4, 'online'), $5, NOW())
       ON CONFLICT (executor_id) DO UPDATE SET
         last_seen_at = NOW(),
         active_runs = COALESCE($2, bridge_executors.active_runs),
         max_concurrent = COALESCE($3, bridge_executors.max_concurrent),
         status = COALESCE($4, CASE WHEN bridge_executors.status = 'offline' THEN 'online' ELSE bridge_executors.status END),
         pid = COALESCE($5, bridge_executors.pid),
         updated_at = NOW()`,
      [
        id,
        input.activeRuns !== undefined ? Math.max(0, Math.trunc(input.activeRuns)) : null,
        input.maxConcurrent !== undefined ? Math.max(1, Math.trunc(input.maxConcurrent)) : null,
        input.status ?? null,
        pid,
      ],
    )
  }

  /**
   * Soft Executor Affinity check executed inside `claimProject` (`SELECT ... FOR UPDATE`).
   * ANTI-STARVATION GUARANTEE: returns `{ allowed: true }` whenever:
   *   - `executorAffinityGraceMs <= 0`
   *   - `preferredExecutorId` is null or equals `claimingExecutorId`
   *   - `preferredExecutorId` is offline, draining, stale (> executorOnlineTtlMs), or at capacity
   *   - the grace window since the latest customer/system event has elapsed
   */
  async evaluateSoftAffinityTx(
    client: PoolClient,
    project: Project,
    claimingExecutorId: string,
  ): Promise<SoftAffinityCheckResult> {
    const graceMs = this.ctx.executorAffinityGraceMs
    const preferred = project.preferredExecutorId ?? null
    if (graceMs <= 0 || !preferred || preferred === claimingExecutorId) {
      return { allowed: true, preferredExecutorId: preferred }
    }

    const isFollowUp =
      project.lastEventSeq > 0 ||
      (project.handoffSummarySeq ?? 0) > 0 ||
      Boolean(project.lastExecutorSeenAt)
    if (!isFollowUp) {
      return { allowed: true, preferredExecutorId: preferred }
    }

    // 1. Check preferred executor liveness, capacity & quota headroom using DB clock
    if (this.ctx.watchLeases) {
      const workerCheck = await this.ctx.watchLeases.isPreferredWorkerHealthyForAffinityTx(
        client,
        preferred,
      )
      if (workerCheck.exists && !workerCheck.healthy) {
        return {
          allowed: true,
          preferredExecutorId: preferred,
          reason: workerCheck.reason ?? 'preferred_unhealthy',
        }
      }
    }

    const execRes = await client.query(
      `SELECT status, active_runs, max_concurrent,
              EXTRACT(EPOCH FROM (NOW() - last_seen_at)) * 1000 AS age_ms
       FROM bridge_executors
       WHERE executor_id = $1`,
      [preferred],
    )

    let preferredOnline = false
    let preferredHasCapacity = true
    if (execRes.rows[0]) {
      const row = execRes.rows[0]
      const ageMs = Number(row.age_ms ?? Number.POSITIVE_INFINITY)
      const status = String(row.status ?? 'offline')
      const activeRuns = Number(row.active_runs ?? 0)
      const maxConcurrent = Number(row.max_concurrent ?? 3)
      preferredOnline =
        status === 'online' && Number.isFinite(ageMs) && ageMs <= this.ctx.executorOnlineTtlMs
      preferredHasCapacity = maxConcurrent <= 0 ? true : activeRuns < maxConcurrent
    } else if (project.lastExecutorSeenAt) {
      const ageRes = await client.query(
        `SELECT EXTRACT(EPOCH FROM (NOW() - last_executor_seen_at)) * 1000 AS age_ms
         FROM projects
         WHERE id = $1`,
        [project.id],
      )
      const ageMs = Number(ageRes.rows[0]?.age_ms ?? Number.POSITIVE_INFINITY)
      preferredOnline = Number.isFinite(ageMs) && ageMs <= this.ctx.executorOnlineTtlMs
    }

    if (!preferredOnline || !preferredHasCapacity) {
      return {
        allowed: true,
        preferredExecutorId: preferred,
        reason: !preferredOnline ? 'preferred_offline_or_stale' : 'preferred_at_capacity',
      }
    }

    // 2. Measure elapsed time since the latest actionable customer/system event (DB clock)
    const winRes = await client.query(
      `SELECT EXTRACT(EPOCH FROM (
         NOW() - COALESCE(
           (SELECT created_at FROM project_events
            WHERE project_id = $1 AND actor_role IN ('customer', 'system')
            ORDER BY seq DESC LIMIT 1),
           updated_at
         )
       )) * 1000 AS elapsed_ms
       FROM projects
       WHERE id = $1`,
      [project.id],
    )
    const rawElapsed = Number(winRes.rows[0]?.elapsed_ms ?? graceMs)
    if (!Number.isFinite(rawElapsed)) {
      return { allowed: true, preferredExecutorId: preferred, reason: 'invalid_window_timestamp' }
    }
    const elapsedMs = Math.max(0, rawElapsed)
    if (elapsedMs >= graceMs) {
      return { allowed: true, preferredExecutorId: preferred, reason: 'grace_window_elapsed' }
    }

    const retryAfterMs = Math.max(50, Math.ceil(graceMs - elapsedMs))
    return {
      allowed: false,
      preferredExecutorId: preferred,
      retryAfterMs,
      reason: 'within_affinity_grace_window',
    }
  }

  async getHandoffContext(projectId: string): Promise<HandoffContextResponse> {
    const project = await this.ctx.getProjectOrThrow(projectId)

    // Execute sequentially to avoid concurrent multi-socket contention on single-worker PGlite
    const eventsRes = await this.ctx.pool.query(
      `SELECT * FROM project_events
       WHERE project_id = $1
       ORDER BY seq DESC
       LIMIT 80`,
      [projectId],
    )
    const filesRes = await this.ctx.pool.query(
      `SELECT id, area, path, filename, bytes, version, created_at
       FROM sandbox_files
       WHERE project_id = $1 AND purged_at IS NULL AND deleted_at IS NULL
       ORDER BY created_at DESC
       LIMIT 60`,
      [projectId],
    )
    const annRes = await this.ctx.pool.query(
      `SELECT id, target_id, preset_label, status, comment, anchor_json
       FROM project_annotations
       WHERE project_id = $1 AND status IN ('open', 'triaged', 'in_progress')
       ORDER BY created_at DESC
       LIMIT $2`,
      [projectId, MAX_UNRESOLVED_ANNOTATIONS],
    )

    const recentTurnsDesc: HandoffRecentTurn[] = []
    for (const row of eventsRes.rows) {
      const evt = mapProjectEvent(row)
      const cleaned = summarizeCleanEvent(evt.payload, evt.actor.role)
      if (!cleaned) continue
      recentTurnsDesc.push({
        seq: evt.seq,
        role: cleaned.role,
        kind: cleaned.kind,
        summary: cleaned.summary,
        createdAt: evt.createdAt,
      })
      if (recentTurnsDesc.length >= MAX_RECENT_TURNS) break
    }
    const recentTurns = recentTurnsDesc.reverse()

    const spaceManifest: HandoffSpaceFileItem[] = filesRes.rows
      .filter((r) => !isInternalHiddenFile(String(r.path ?? ''), String(r.filename ?? '')))
      .sort((a, b) => areaPriority(a.area as SandboxArea) - areaPriority(b.area as SandboxArea))
      .slice(0, MAX_SPACE_MANIFEST_FILES)
      .map((r) => ({
        fileId: String(r.id),
        area: r.area as SandboxArea,
        path: String(r.path),
        filename: String(r.filename),
        bytes: Number(r.bytes ?? 0),
        version: r.version ? String(r.version) : null,
      }))

    const unresolvedAnnotations: HandoffUnresolvedAnnotation[] = annRes.rows.map((r) => {
      const anchor = (r.anchor_json ?? {}) as {
        locator?: { sectionTitle?: string; exact?: string; quote?: string }
      }
      const sectionTitle =
        typeof anchor.locator?.sectionTitle === 'string' && anchor.locator.sectionTitle.trim()
          ? sanitizeHandoffText(anchor.locator.sectionTitle, 256)
          : null
      const rawQuote =
        typeof anchor.locator?.exact === 'string' && anchor.locator.exact.trim()
          ? anchor.locator.exact
          : typeof anchor.locator?.quote === 'string' && anchor.locator.quote.trim()
            ? anchor.locator.quote
            : null
      const quote = rawQuote ? sanitizeHandoffText(rawQuote, 300) : null
      return {
        id: String(r.id),
        targetId: String(r.target_id),
        presetLabel: sanitizeHandoffText(String(r.preset_label ?? ''), 120),
        status: r.status as HandoffUnresolvedAnnotation['status'],
        comment:
          r.comment !== null && r.comment !== undefined
            ? sanitizeHandoffText(String(r.comment), 400)
            : null,
        sectionTitle,
        quote,
      }
    })

    const storedSummary = project.handoffSummary
      ? sanitizeHandoffText(project.handoffSummary, MAX_HANDOFF_SUMMARY_CHARS)
      : null

    let effectiveSummary = storedSummary
    let effectiveSeq = project.handoffSummarySeq ?? 0
    if (!effectiveSummary && recentTurns.length > 0) {
      effectiveSummary = buildDeterministicHandoffSummary({
        projectTitle: project.title,
        projectStatus: project.status,
        recentTurns,
        deliverableNames: spaceManifest
          .filter((f) => f.area === 'deliverables')
          .map((f) => f.filename),
        unresolvedAnnotationCount: unresolvedAnnotations.length,
      })
      effectiveSeq = recentTurns[recentTurns.length - 1]!.seq
    }

    // Bounded read-only USER_MEMORY (`偏好与规范.md`, <= 4 KB) + effective per-space personalization
    let userMemory = await getBoundedOwnerPreferencesForPrompt(
      this.ctx,
      project.subject,
      MAX_USER_MEMORY_PROMPT_BYTES,
    ).catch(() => null)
    const rawSpacePers =
      project.kind !== 'main' && project.intakeData && typeof project.intakeData === 'object'
        ? (project.intakeData as Record<string, unknown>).personalization
        : undefined
    const parsedGlobalPers = parseGlobalPersonalizationFromMarkdown(userMemory?.content ?? '', userMemory?.updatedAt ?? null)
    const spacePers = project.kind !== 'main' ? normalizeSpacePersonalization(rawSpacePers) : null
    const persPromptBlock = formatEffectivePersonalizationForPrompt(parsedGlobalPers, spacePers, project.title)
    if (persPromptBlock) {
      const mergedRaw = userMemory?.content
        ? `${persPromptBlock}\n\n${userMemory.content}`
        : persPromptBlock
      const bounded = truncateUtf8ToByteLimit(mergedRaw, MAX_USER_MEMORY_PROMPT_BYTES)
      userMemory = {
        fileId: userMemory?.fileId ?? `pers_${project.id}`,
        path: userMemory?.path ?? '偏好与规范.md',
        content: bounded.content,
        sha256: userMemory?.sha256 ?? '0'.repeat(64),
        bytes: bounded.bytes,
        truncated: Boolean(userMemory?.truncated || bounded.truncated),
        updatedAt: userMemory?.updatedAt ?? project.updatedAt,
        readOnly: true,
      }
    }

    return {
      projectId: project.id,
      sessionEpoch: project.sessionEpoch ?? 1,
      preferredExecutorId: project.preferredExecutorId ?? null,
      handoffSummary: effectiveSummary,
      handoffSummarySeq: effectiveSeq,
      recentTurns,
      spaceManifest,
      unresolvedAnnotations,
      ...(userMemory ? { userMemory } : {}),
    }
  }

  async updateHandoffSummary(
    projectId: string,
    actorExecutorId: string | undefined,
    rawBody: unknown,
  ): Promise<UpdateHandoffSummaryResponse> {
    const body = UpdateHandoffSummaryRequestSchema.parse(rawBody)
    const sanitized = sanitizeHandoffText(body.handoffSummary, MAX_HANDOFF_SUMMARY_CHARS)
    if (!sanitized) {
      throw new HttpError(400, 'invalid_handoff_summary', 'handoffSummary cannot be empty after sanitization')
    }
    const preferredExecutor = body.preferredExecutorId?.trim() || actorExecutorId?.trim() || null

    return withTransaction(this.ctx.pool, async (client) => {
      const { rows } = await client.query(
        `SELECT id, preferred_executor_id, handoff_summary, handoff_summary_seq, session_epoch
         FROM projects
         WHERE id = $1
         FOR UPDATE`,
        [projectId],
      )
      if (!rows[0]) {
        throw new HttpError(404, 'project_not_found', `Project not found: ${projectId}`)
      }
      const existingSeq = Number(rows[0].handoff_summary_seq ?? 0)
      const existingEpoch = Number(rows[0].session_epoch ?? 1)
      const existingPreferred = rows[0].preferred_executor_id
        ? String(rows[0].preferred_executor_id)
        : null

      if (body.handoffSummarySeq < existingSeq) {
        return {
          projectId,
          sessionEpoch: existingEpoch,
          preferredExecutorId: existingPreferred,
          handoffSummary: rows[0].handoff_summary ? String(rows[0].handoff_summary) : null,
          handoffSummarySeq: existingSeq,
          updated: false,
        }
      }

      const nextEpoch = body.bumpSessionEpoch ? existingEpoch + 1 : existingEpoch
      const nextPreferred = preferredExecutor ?? existingPreferred
      await client.query(
        `UPDATE projects
         SET handoff_summary = $2,
             handoff_summary_seq = $3,
             preferred_executor_id = $4::text,
             last_executor_seen_at = CASE WHEN $4::text IS NOT NULL THEN NOW() ELSE last_executor_seen_at END,
             session_epoch = $5
         WHERE id = $1`,
        [projectId, sanitized, body.handoffSummarySeq, nextPreferred, nextEpoch],
      )
      if (preferredExecutor) {
        await this.recordExecutorPresenceTx(client, { executorId: preferredExecutor })
      }
      return {
        projectId,
        sessionEpoch: nextEpoch,
        preferredExecutorId: nextPreferred,
        handoffSummary: sanitized,
        handoffSummarySeq: body.handoffSummarySeq,
        updated: true,
      }
    })
  }

  /**
   * Automatic deterministic fallback updater called inside completed turn writes (`postAgentEvent`
   * / `publishDeliverables`) so L2 cloud handoff memory stays fresh even if an executor crashes
   * before posting a custom summary. Never overwrites a newer `handoff_summary_seq`.
   */
  async refreshDeterministicHandoffSummaryTx(
    client: PoolClient,
    projectId: string,
    latestSeq: number,
    _executorId?: string | null,
  ): Promise<void> {
    const projRes = await client.query(
      `SELECT title, status, handoff_summary_seq
       FROM projects
       WHERE id = $1`,
      [projectId],
    )
    const projRow = projRes.rows[0]
    if (!projRow) return
    const existingSeq = Number(projRow.handoff_summary_seq ?? 0)
    if (existingSeq >= latestSeq) return

    // Sequential queries on single PoolClient (pg deprecates concurrent queries on one client)
    const eventsRes = await client.query(
      `SELECT * FROM project_events
       WHERE project_id = $1
       ORDER BY seq DESC
       LIMIT 40`,
      [projectId],
    )
    const delivRes = await client.query(
      `SELECT filename FROM sandbox_files
       WHERE project_id = $1 AND area = 'deliverables' AND purged_at IS NULL AND deleted_at IS NULL
       ORDER BY created_at DESC
       LIMIT 6`,
      [projectId],
    )
    const annRes = await client.query(
      `SELECT COUNT(*)::int AS cnt FROM project_annotations
       WHERE project_id = $1 AND status IN ('open', 'triaged', 'in_progress')`,
      [projectId],
    )

    const recentTurnsDesc: HandoffRecentTurn[] = []
    for (const row of eventsRes.rows) {
      const evt = mapProjectEvent(row)
      const cleaned = summarizeCleanEvent(evt.payload, evt.actor.role)
      if (!cleaned) continue
      recentTurnsDesc.push({
        seq: evt.seq,
        role: cleaned.role,
        kind: cleaned.kind,
        summary: cleaned.summary,
        createdAt: evt.createdAt,
      })
      if (recentTurnsDesc.length >= MAX_RECENT_TURNS) break
    }
    const recentTurns = recentTurnsDesc.reverse()
    if (recentTurns.length === 0) return

    const summary = buildDeterministicHandoffSummary({
      projectTitle: String(projRow.title ?? projectId),
      projectStatus: String(projRow.status ?? 'in_progress'),
      recentTurns,
      deliverableNames: delivRes.rows.map((r) => String(r.filename)),
      unresolvedAnnotationCount: Number(annRes.rows[0]?.cnt ?? 0),
    })

    // Only update handoff summary fields; preferred_executor_id is owned strictly by claim/heartbeat/handoff-summary
    await client.query(
      `UPDATE projects
       SET handoff_summary = $2,
           handoff_summary_seq = $3
       WHERE id = $1 AND handoff_summary_seq < $3`,
      [projectId, summary, latestSeq],
    )
  }
}
