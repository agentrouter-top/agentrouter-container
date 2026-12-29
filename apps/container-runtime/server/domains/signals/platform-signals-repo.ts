// Universal Platform Signal Bus repository + WeakMap<Pool, EventEmitter> registry.
// Provides idempotent schema bootstrapping, zero-secret/PII sanitization, transactional signal insertion,
// cursor pagination, and monotonic ack/resolve state transitions.
import { randomUUID } from 'node:crypto'
import type { EventEmitter } from 'node:events'
import type { Pool, PoolClient } from 'pg'
import {
  AckPlatformSignalRequestSchema,
  CANONICAL_MESH_TOPICS,
  EmitPlatformSignalRequestSchema,
  PlatformSignalActorRoleSchema,
  PlatformSignalSeveritySchema,
  PlatformSignalSourceSchema,
  PlatformSignalStatusSchema,
  PlatformSignalTopicSchema,
  type AckPlatformSignalResponse,
  type EmitPlatformSignalResponse,
  type ListPlatformSignalsResponse,
  type MeshTrustLevel,
  type MeshWakeupPolicy,
  type PlatformSignal,
  type PlatformSignalActorRole,
  type PlatformSignalSeverity,
  type PlatformSignalSource,
  type PlatformSignalStatus,
} from '@agentrouter-top/container-protocol'
import { withTransaction } from '../../db.ts'
import { HttpError } from '../../errors.ts'
import { sanitizeFeedbackText } from '../feedback/feedback-sanitizer.ts'
import { toIso, toIsoOrNull } from '../shared/mappers.ts'

// ---- WeakMap<Pool, EventEmitter> Registry ---------------------------------------------------------------
// Registered once in `server/http.ts` (`createContainerRuntimeServer`) so every transactional signal
// writer (customer feedback, inline rating, bridge MCP feedback, threads, ops intake) pushes live
// onto `store.eventsBus` with zero edits to `server/store.ts` or `server/routes/bridge.ts`.

const poolEventsBuses = new WeakMap<Pool, EventEmitter>()

export function registerSignalEventsBus(pool: Pool, eventsBus: EventEmitter): void {
  poolEventsBuses.set(pool, eventsBus)
}

export function getSignalEventsBus(pool: Pool): EventEmitter | undefined {
  return poolEventsBuses.get(pool)
}

export function emitPlatformSignalLive(
  pool: Pool,
  signal: PlatformSignal,
  explicitBus?: EventEmitter,
): void {
  const bus = explicitBus ?? getSignalEventsBus(pool)
  bus?.emit('platform_signal', signal)
}

export function emitPlatformSignalUpdatedLive(
  pool: Pool,
  signal: PlatformSignal,
  explicitBus?: EventEmitter,
): void {
  const bus = explicitBus ?? getSignalEventsBus(pool)
  bus?.emit('platform_signal_updated', signal)
}

// ---- Idempotent Schema Bootstrap (mirrors server/db.ts) -------------------------------------------------

const SIGNAL_BUS_SCHEMA_STATEMENTS: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS platform_signals (
    seq BIGSERIAL PRIMARY KEY,
    id TEXT NOT NULL UNIQUE,
    topic TEXT NOT NULL,
    severity TEXT NOT NULL DEFAULT 'medium'
      CHECK (severity IN ('critical', 'high', 'medium', 'low', 'info')),
    status TEXT NOT NULL DEFAULT 'pending'
      CHECK (status IN ('pending', 'acked', 'resolved')),
    source TEXT NOT NULL,
    project_id TEXT,
    thread_id TEXT,
    subject TEXT,
    actor_role TEXT NOT NULL DEFAULT 'system'
      CHECK (actor_role IN ('customer', 'agent', 'operator', 'platform_agent', 'system')),
    actor_id TEXT,
    title TEXT NOT NULL,
    summary TEXT NOT NULL,
    payload_json JSONB NOT NULL DEFAULT '{}'::jsonb,
    untrusted_telemetry BOOLEAN NOT NULL DEFAULT TRUE CHECK (untrusted_telemetry = TRUE),
    scrub_applied BOOLEAN NOT NULL DEFAULT FALSE,
    idempotency_key TEXT,
    acked_by TEXT,
    acked_at TIMESTAMPTZ,
    resolved_by TEXT,
    resolved_at TIMESTAMPTZ,
    ack_note TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`,
  `CREATE INDEX IF NOT EXISTS idx_platform_signals_status_seq
     ON platform_signals (status, seq ASC)`,
  `CREATE INDEX IF NOT EXISTS idx_platform_signals_topic_seq
     ON platform_signals (topic, seq ASC)`,
  `CREATE INDEX IF NOT EXISTS idx_platform_signals_project_seq
     ON platform_signals (project_id, seq DESC) WHERE project_id IS NOT NULL`,
  `CREATE INDEX IF NOT EXISTS idx_platform_signals_thread_seq
     ON platform_signals (thread_id, seq DESC) WHERE thread_id IS NOT NULL`,
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_platform_signals_idem
     ON platform_signals (idempotency_key) WHERE idempotency_key IS NOT NULL`,

  `CREATE TABLE IF NOT EXISTS platform_threads (
    id TEXT PRIMARY KEY,
    subject TEXT NOT NULL,
    project_id TEXT,
    kind TEXT NOT NULL
      CHECK (kind IN ('feedback', 'rating', 'design_cocreate', 'support', 'iteration_request', 'outreach')),
    status TEXT NOT NULL DEFAULT 'open'
      CHECK (status IN ('open', 'awaiting_user', 'awaiting_platform', 'resolved', 'archived')),
    title TEXT NOT NULL,
    priority TEXT NOT NULL DEFAULT 'medium'
      CHECK (priority IN ('critical', 'high', 'medium', 'low')),
    unread_by_user_count INTEGER NOT NULL DEFAULT 0 CHECK (unread_by_user_count >= 0),
    unread_by_platform_count INTEGER NOT NULL DEFAULT 0 CHECK (unread_by_platform_count >= 0),
    last_message_seq BIGINT NOT NULL DEFAULT 0,
    last_message_at TIMESTAMPTZ,
    metadata_json JSONB NOT NULL DEFAULT '{}'::jsonb,
    untrusted_telemetry BOOLEAN NOT NULL DEFAULT TRUE CHECK (untrusted_telemetry = TRUE),
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`,
  `CREATE INDEX IF NOT EXISTS idx_platform_threads_subject_updated
     ON platform_threads (subject, updated_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_platform_threads_status_updated
     ON platform_threads (status, updated_at DESC)`,
  `CREATE INDEX IF NOT EXISTS idx_platform_threads_project_updated
     ON platform_threads (project_id, updated_at DESC) WHERE project_id IS NOT NULL`,

  `CREATE TABLE IF NOT EXISTS platform_thread_messages (
    seq BIGSERIAL PRIMARY KEY,
    id TEXT NOT NULL UNIQUE,
    thread_id TEXT NOT NULL REFERENCES platform_threads(id) ON DELETE CASCADE,
    author_role TEXT NOT NULL
      CHECK (author_role IN ('user', 'platform_agent', 'operator', 'system')),
    author_id TEXT NOT NULL,
    author_name TEXT,
    body TEXT NOT NULL,
    rich_blocks_json JSONB NOT NULL DEFAULT '[]'::jsonb,
    signal_id TEXT,
    untrusted_telemetry BOOLEAN NOT NULL DEFAULT TRUE CHECK (untrusted_telemetry = TRUE),
    scrub_applied BOOLEAN NOT NULL DEFAULT FALSE,
    idempotency_key TEXT,
    created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
  )`,
  `CREATE INDEX IF NOT EXISTS idx_platform_thread_messages_thread_seq
     ON platform_thread_messages (thread_id, seq ASC)`,
  `CREATE UNIQUE INDEX IF NOT EXISTS idx_platform_thread_messages_idem
     ON platform_thread_messages (thread_id, idempotency_key) WHERE idempotency_key IS NOT NULL`,
  `ALTER TABLE platform_thread_messages
     DROP CONSTRAINT IF EXISTS platform_thread_messages_author_role_check`,
  `ALTER TABLE platform_thread_messages
     ADD CONSTRAINT platform_thread_messages_author_role_check
     CHECK (author_role IN ('user', 'project_agent', 'platform_agent', 'operator', 'system'))`,
  `ALTER TABLE platform_thread_messages
     ADD COLUMN IF NOT EXISTS audience TEXT NOT NULL DEFAULT 'all'`,
  `ALTER TABLE platform_thread_messages
     DROP CONSTRAINT IF EXISTS platform_thread_messages_audience_check`,
  `ALTER TABLE platform_thread_messages
     ADD CONSTRAINT platform_thread_messages_audience_check
     CHECK (audience IN ('all', 'user_visible', 'agent_only'))`,
  `ALTER TABLE platform_thread_messages
     ADD COLUMN IF NOT EXISTS metadata_json JSONB NOT NULL DEFAULT '{}'::jsonb`,
  `CREATE INDEX IF NOT EXISTS idx_platform_thread_messages_thread_audience_seq
     ON platform_thread_messages (thread_id, audience, seq ASC)`,
  `CREATE INDEX IF NOT EXISTS idx_platform_threads_feedback_id
     ON platform_threads ((metadata_json->>'feedbackId'))
     WHERE (metadata_json->>'feedbackId') IS NOT NULL`,
  `CREATE INDEX IF NOT EXISTS idx_platform_threads_source_signal_id
     ON platform_threads ((metadata_json->>'sourceSignalId'))
     WHERE (metadata_json->>'sourceSignalId') IS NOT NULL`,
]

const bootstrappedSignalPools = new WeakMap<Pool, Promise<void>>()

export function ensureSignalBusSchema(pool: Pool): Promise<void> {
  let promise = bootstrappedSignalPools.get(pool)
  if (!promise) {
    promise = (async () => {
      for (const sql of SIGNAL_BUS_SCHEMA_STATEMENTS) {
        await pool.query(sql)
      }
    })().catch((err) => {
      bootstrappedSignalPools.delete(pool)
      throw err
    })
    bootstrappedSignalPools.set(pool, promise)
  }
  return promise
}

// ---- Payload Sanitization -------------------------------------------------------------------------------

const FORBIDDEN_PAYLOAD_KEY_RE =
  /(?:secret|token|password|passwd|auth|cookie|apikey|api_key|private_?key|credential|raw_?excerpt|document_?body|file_?content|full_?text|transcript)/i

const MAX_PAYLOAD_KEYS = 32
const MAX_PAYLOAD_KEY_CHARS = 64
const MAX_PAYLOAD_VALUE_CHARS = 800
const MAX_PAYLOAD_ARRAY_ITEMS = 24
const MAX_PAYLOAD_DEPTH = 4
const DEFAULT_MAX_PAYLOAD_SERIALIZED_CHARS = 4000

function sanitizePayloadValue(
  value: unknown,
  depth: number,
  state: { scrubbed: boolean },
): unknown {
  if (value === null || value === undefined) return null
  if (typeof value === 'boolean') return value
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : null
  }
  if (typeof value === 'string') {
    const res = sanitizeFeedbackText(value, {
      maxChars: MAX_PAYLOAD_VALUE_CHARS,
      preserveNewlines: true,
    })
    if (res.scrubbed) state.scrubbed = true
    return res.text
  }
  if (depth >= MAX_PAYLOAD_DEPTH) {
    state.scrubbed = true
    return '[TRIMMED]'
  }
  if (Array.isArray(value)) {
    const sliced = value.slice(0, MAX_PAYLOAD_ARRAY_ITEMS)
    if (value.length > MAX_PAYLOAD_ARRAY_ITEMS) state.scrubbed = true
    return sliced.map((item) => sanitizePayloadValue(item, depth + 1, state))
  }
  if (typeof value === 'object') {
    const out: Record<string, unknown> = {}
    let count = 0
    for (const [rawKey, rawVal] of Object.entries(value as Record<string, unknown>)) {
      if (count >= MAX_PAYLOAD_KEYS) {
        state.scrubbed = true
        break
      }
      const keyRes = sanitizeFeedbackText(rawKey, { maxChars: MAX_PAYLOAD_KEY_CHARS })
      if (keyRes.scrubbed) state.scrubbed = true
      const cleanKey = keyRes.text
      if (!cleanKey) continue
      if (FORBIDDEN_PAYLOAD_KEY_RE.test(cleanKey)) {
        state.scrubbed = true
        continue
      }
      out[cleanKey] = sanitizePayloadValue(rawVal, depth + 1, state)
      count += 1
    }
    return out
  }
  state.scrubbed = true
  return null
}

/**
 * Sanitizes signal or thread metadata payloads: drops forbidden secret/raw-excerpt keys,
 * scrubs secrets/PII/host paths/prompt tags from all string values, and enforces a strict
 * serialized character ceiling (default 4,000 chars).
 */
export function sanitizeSignalPayload(
  raw: unknown,
  maxSerializedChars = DEFAULT_MAX_PAYLOAD_SERIALIZED_CHARS,
): { payload: Record<string, unknown>; scrubApplied: boolean } {
  if (raw === null || raw === undefined) {
    return { payload: {}, scrubApplied: false }
  }
  const state = { scrubbed: false }
  let normalized: Record<string, unknown>

  if (typeof raw === 'object' && !Array.isArray(raw)) {
    normalized = sanitizePayloadValue(raw, 0, state) as Record<string, unknown>
  } else {
    state.scrubbed = true
    normalized = {}
  }

  const serialized = JSON.stringify(normalized)
  if (Array.from(serialized).length > maxSerializedChars) {
    state.scrubbed = true
    const bounded: Record<string, unknown> = {}
    for (const [k, v] of Object.entries(normalized)) {
      const candidate = { ...bounded, [k]: v }
      if (Array.from(JSON.stringify(candidate)).length > maxSerializedChars) {
        break
      }
      bounded[k] = v
    }
    normalized = bounded
  }

  return {
    payload: normalized,
    scrubApplied: state.scrubbed,
  }
}

// ---- Row Mapper -----------------------------------------------------------------------------------------

export function mapPlatformSignalRow(row: Record<string, unknown>): PlatformSignal {
  const rawPayload = row.payload_json
  const payload =
    rawPayload && typeof rawPayload === 'object' && !Array.isArray(rawPayload)
      ? (rawPayload as Record<string, unknown>)
      : {}
  return {
    seq: Number(row.seq),
    id: String(row.id),
    topic: String(row.topic),
    severity: row.severity as PlatformSignalSeverity,
    status: row.status as PlatformSignalStatus,
    source: row.source as PlatformSignalSource,
    projectId: row.project_id ? String(row.project_id) : null,
    threadId: row.thread_id ? String(row.thread_id) : null,
    subject: row.subject ? String(row.subject) : null,
    actorRole: row.actor_role as PlatformSignalActorRole,
    actorId: row.actor_id ? String(row.actor_id) : null,
    title: String(row.title),
    summary: String(row.summary),
    payload,
    // Anti-prompt-injection invariant: ALWAYS true
    untrustedTelemetry: true,
    scrubApplied: Boolean(row.scrub_applied),
    idempotencyKey: row.idempotency_key ? String(row.idempotency_key) : null,
    ackedBy: row.acked_by ? String(row.acked_by) : null,
    ackedAt: toIsoOrNull(row.acked_at),
    resolvedBy: row.resolved_by ? String(row.resolved_by) : null,
    resolvedAt: toIsoOrNull(row.resolved_at),
    ackNote: row.ack_note !== null && row.ack_note !== undefined ? String(row.ack_note) : null,
    fromUri: row.from_uri ? String(row.from_uri) : null,
    toUri: row.to_uri ? String(row.to_uri) : null,
    traceId: row.trace_id ? String(row.trace_id) : null,
    ...(row.conversation_id ? { conversationId: String(row.conversation_id) } : {}),
    ...(row.sender_uri ? { senderUri: String(row.sender_uri) } : {}),
    hopCount:
      row.hop_count !== null && row.hop_count !== undefined ? Number(row.hop_count) : 0,
    maxHops: row.max_hops !== null && row.max_hops !== undefined ? Number(row.max_hops) : 3,
    wakeupPolicy: (row.wakeup_policy === 'when_idle' || row.wakeup_policy === 'urgent'
      ? row.wakeup_policy
      : 'passive_index') as MeshWakeupPolicy,
    trustLevel: (row.trust_level === 'trusted_platform' ||
    row.trust_level === 'trusted_project' ||
    row.trust_level === 'trusted_system' ||
    row.trust_level === 'peer_friend'
      ? row.trust_level
      : 'untrusted_external') as MeshTrustLevel,
    createdAt: toIso(row.created_at),
    updatedAt: toIso(row.updated_at),
  }
}

// ---- Transactional Insert -------------------------------------------------------------------------------

export interface InsertPlatformSignalTxInput {
  topic: string
  severity?: PlatformSignalSeverity
  source: PlatformSignalSource
  projectId?: string | null
  threadId?: string | null
  subject?: string | null
  actorRole?: PlatformSignalActorRole
  actorId?: string | null
  title: string
  summary: string
  payload?: Record<string, unknown>
  idempotencyKey?: string | null
  /** Marks `scrubApplied = true` when caller already scrubbed source fields before building title/summary. */
  preScrubbed?: boolean
}

export const MESH_RESERVED_SIGNAL_TOPICS: ReadonlySet<string> = new Set(CANONICAL_MESH_TOPICS)

export const AGENT_FORBIDDEN_SIGNAL_TOPICS: ReadonlySet<string> = new Set([
  'platform.agent_reply',
  'owner.iteration_request',
  'channel.wechat.bound',
  'project.milestone.delivered',
  ...CANONICAL_MESH_TOPICS,
])

const AGENT_FORBIDDEN_TOPIC_PREFIXES: readonly string[] = ['quota.', 'billing.']

export type SignalCallerAuth = 'admin' | 'bridge' | 'internal'

export function assertAllowedSignalTopicForActor(
  topic: string,
  actorRole: PlatformSignalActorRole,
  source: PlatformSignalSource,
  callerAuth: SignalCallerAuth = 'bridge',
): void {
  if (MESH_RESERVED_SIGNAL_TOPICS.has(topic)) {
    throw new HttpError(403, 'forbidden_signal_topic', `Mesh/external-ingest topic "${topic}" must be emitted via /api/bridge/v1/mesh/send or the internal ingest substrate`)
  }
  const untrusted =
    callerAuth === 'bridge' ||
    actorRole === 'agent' || actorRole === 'customer' || source === 'agent_mcp' || source === 'customer_ui' ||
    (source === 'bridge_cli' && actorRole !== 'operator' && actorRole !== 'system')
  if (untrusted && (AGENT_FORBIDDEN_SIGNAL_TOPICS.has(topic) || AGENT_FORBIDDEN_TOPIC_PREFIXES.some((p) => topic.startsWith(p)))) {
    throw new HttpError(403, 'forbidden_signal_topic', `Project/MCP agents are not allowed to emit signal topic: ${topic}`)
  }
  if (
    callerAuth === 'bridge' &&
    (source === 'system' || source === 'webhook_intake' || actorRole === 'system' || actorRole === 'operator' || actorRole === 'platform_agent')
  ) {
    throw new HttpError(403, 'forbidden_signal_actor', `Bridge callers cannot spoof privileged signal source "${source}" or actorRole "${actorRole}"`)
  }
}

export function cleanOptionalId(raw: string | null | undefined, maxLen: number): string | null {
  if (!raw) return null
  const trimmed = raw.replace(/[\u0000-\u001F\u007F]/g, '').trim()
  if (!trimmed) return null
  return trimmed.slice(0, maxLen)
}

export async function insertPlatformSignalTx(
  client: PoolClient,
  input: InsertPlatformSignalTxInput,
): Promise<{ signal: PlatformSignal; deduplicated: boolean }> {
  const topic = PlatformSignalTopicSchema.parse(input.topic)
  const severity = PlatformSignalSeveritySchema.parse(input.severity ?? 'medium')
  const source = PlatformSignalSourceSchema.parse(input.source)
  const actorRole = PlatformSignalActorRoleSchema.parse(input.actorRole ?? 'system')

  const idemKey = cleanOptionalId(input.idempotencyKey, 128)
  if (idemKey) {
    const existing = await client.query(
      `SELECT * FROM platform_signals WHERE idempotency_key = $1`,
      [idemKey],
    )
    if (existing.rows[0]) {
      return { signal: mapPlatformSignalRow(existing.rows[0]), deduplicated: true }
    }
  }

  const titleRes = sanitizeFeedbackText(input.title, { maxChars: 200 })
  const safeTitle = titleRes.text || '[REDACTED]'
  const summaryRes = sanitizeFeedbackText(input.summary, { maxChars: 1000 })
  const safeSummary = summaryRes.text || '[REDACTED]'
  const payloadRes = sanitizeSignalPayload(input.payload ?? {})

  const scrubApplied = Boolean(
    input.preScrubbed ||
      titleRes.scrubbed ||
      !titleRes.text ||
      summaryRes.scrubbed ||
      !summaryRes.text ||
      payloadRes.scrubApplied,
  )

  const id = `sig_${randomUUID().replace(/-/g, '').slice(0, 12)}`
  const projectId = cleanOptionalId(input.projectId, 128)
  const threadId = cleanOptionalId(input.threadId, 64)
  const subject = cleanOptionalId(input.subject, 256)
  const actorId = cleanOptionalId(input.actorId, 128)

  const params = [
    id,
    topic,
    severity,
    source,
    projectId,
    threadId,
    subject,
    actorRole,
    actorId,
    safeTitle,
    safeSummary,
    JSON.stringify(payloadRes.payload),
    scrubApplied,
    idemKey,
  ]

  if (idemKey) {
    const { rows } = await client.query(
      `INSERT INTO platform_signals (
         id, topic, severity, status, source, project_id, thread_id, subject,
         actor_role, actor_id, title, summary, payload_json,
         untrusted_telemetry, scrub_applied, idempotency_key, created_at, updated_at
       ) VALUES (
         $1, $2, $3, 'pending', $4, $5, $6, $7,
         $8, $9, $10, $11, $12::jsonb,
         TRUE, $13, $14, date_trunc('milliseconds', NOW()), date_trunc('milliseconds', NOW())
       )
       ON CONFLICT (idempotency_key) WHERE idempotency_key IS NOT NULL DO NOTHING
       RETURNING *`,
      params,
    )
    if (rows[0]) {
      return { signal: mapPlatformSignalRow(rows[0]), deduplicated: false }
    }
    const existing = await client.query(
      `SELECT * FROM platform_signals WHERE idempotency_key = $1`,
      [idemKey],
    )
    if (existing.rows[0]) {
      return { signal: mapPlatformSignalRow(existing.rows[0]), deduplicated: true }
    }
    throw new Error(`Failed to resolve platform_signals row after idempotency conflict: ${idemKey}`)
  }

  const { rows } = await client.query(
    `INSERT INTO platform_signals (
       id, topic, severity, status, source, project_id, thread_id, subject,
       actor_role, actor_id, title, summary, payload_json,
       untrusted_telemetry, scrub_applied, idempotency_key, created_at, updated_at
     ) VALUES (
       $1, $2, $3, 'pending', $4, $5, $6, $7,
       $8, $9, $10, $11, $12::jsonb,
       TRUE, $13, $14, date_trunc('milliseconds', NOW()), date_trunc('milliseconds', NOW())
     )
     RETURNING *`,
    params,
  )
  return { signal: mapPlatformSignalRow(rows[0]!), deduplicated: false }
}

// ---- Public Signal Operations ---------------------------------------------------------------------------

export async function emitPlatformSignal(
  pool: Pool,
  rawBody: unknown,
  options: { eventsBus?: EventEmitter; defaultActorId?: string; callerAuth?: SignalCallerAuth } = {},
): Promise<EmitPlatformSignalResponse> {
  const parsed = EmitPlatformSignalRequestSchema.parse(rawBody)
  assertAllowedSignalTopicForActor(parsed.topic, parsed.actorRole, parsed.source, options.callerAuth)
  await ensureSignalBusSchema(pool)

  const result = await withTransaction(pool, (client) =>
    insertPlatformSignalTx(client, {
      topic: parsed.topic,
      severity: parsed.severity,
      source: parsed.source,
      projectId: parsed.projectId ?? null,
      threadId: parsed.threadId ?? null,
      subject: parsed.subject ?? null,
      actorRole: parsed.actorRole,
      actorId: parsed.actorId ?? options.defaultActorId ?? null,
      title: parsed.title,
      summary: parsed.summary,
      payload: parsed.payload,
      idempotencyKey: parsed.idempotencyKey ?? null,
    }),
  )

  if (!result.deduplicated) {
    emitPlatformSignalLive(pool, result.signal, options.eventsBus)
  }

  return {
    ok: true,
    signal: result.signal,
    deduplicated: result.deduplicated,
  }
}

export interface ListPlatformSignalsQuery {
  afterSeq?: number
  topics?: string[]
  statuses?: PlatformSignalStatus[]
  severities?: PlatformSignalSeverity[]
  projectId?: string
  threadId?: string
  limit?: number
}

function parseCsvList(raw: string | null): string[] {
  if (!raw) return []
  return raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
}

export function parseSignalFilterQuery(url: URL): ListPlatformSignalsQuery {
  const query: ListPlatformSignalsQuery = {}

  const rawAfterSeq = url.searchParams.get('afterSeq')?.trim()
  const rawCursor = url.searchParams.get('cursor')?.trim()
  const seqCandidates = [rawAfterSeq, rawCursor].filter((v): v is string => Boolean(v && v !== ''))
  if (seqCandidates.length > 0) {
    let maxSeq = 0
    for (const raw of seqCandidates) {
      const n = Number(raw)
      if (!Number.isInteger(n) || n < 0) {
        throw new HttpError(400, 'invalid_query', 'afterSeq/cursor must be a non-negative integer')
      }
      if (n > maxSeq) maxSeq = n
    }
    query.afterSeq = maxSeq
  }

  const rawTopics = parseCsvList(url.searchParams.get('topics'))
  if (rawTopics.length > 0 && !rawTopics.includes('*')) {
    const validated: string[] = []
    for (const t of rawTopics) {
      const parsed = PlatformSignalTopicSchema.safeParse(t)
      if (!parsed.success) {
        throw new HttpError(400, 'invalid_query', `Invalid signal topic: ${t}`)
      }
      validated.push(parsed.data)
    }
    query.topics = validated
  }

  const rawStatuses = parseCsvList(url.searchParams.get('status'))
  if (rawStatuses.length > 0) {
    const validated: PlatformSignalStatus[] = []
    for (const s of rawStatuses) {
      const parsed = PlatformSignalStatusSchema.safeParse(s)
      if (!parsed.success) {
        throw new HttpError(400, 'invalid_query', `Invalid signal status: ${s}`)
      }
      validated.push(parsed.data)
    }
    query.statuses = validated
  }

  const rawSeverities = parseCsvList(url.searchParams.get('severity'))
  if (rawSeverities.length > 0) {
    const validated: PlatformSignalSeverity[] = []
    for (const sev of rawSeverities) {
      const parsed = PlatformSignalSeveritySchema.safeParse(sev)
      if (!parsed.success) {
        throw new HttpError(400, 'invalid_query', `Invalid signal severity: ${sev}`)
      }
      validated.push(parsed.data)
    }
    query.severities = validated
  }

  const rawProjectId = url.searchParams.get('projectId')?.trim()
  if (rawProjectId) {
    query.projectId = rawProjectId.slice(0, 128)
  }

  const rawThreadId = url.searchParams.get('threadId')?.trim()
  if (rawThreadId) {
    query.threadId = rawThreadId.slice(0, 64)
  }

  const rawLimit = url.searchParams.get('limit')?.trim()
  if (rawLimit !== undefined && rawLimit !== '') {
    const n = Number(rawLimit)
    if (!Number.isInteger(n) || n < 1 || n > 200) {
      throw new HttpError(400, 'invalid_query', 'limit must be an integer between 1 and 200')
    }
    query.limit = n
  }

  return query
}

export async function listPlatformSignals(
  pool: Pool,
  query: ListPlatformSignalsQuery = {},
): Promise<ListPlatformSignalsResponse> {
  await ensureSignalBusSchema(pool)

  const afterSeq = Math.max(0, Math.floor(query.afterSeq ?? 0))
  const limit = Math.max(1, Math.min(200, Math.floor(query.limit ?? 50)))

  const conditions: string[] = ['seq > $1']
  const params: unknown[] = [afterSeq]
  const pushParam = (val: unknown): string => {
    params.push(val)
    return `$${params.length}`
  }

  if (query.topics && query.topics.length > 0) {
    conditions.push(`topic = ANY(${pushParam(query.topics)}::text[])`)
  }
  if (query.statuses && query.statuses.length > 0) {
    conditions.push(`status = ANY(${pushParam(query.statuses)}::text[])`)
  }
  if (query.severities && query.severities.length > 0) {
    conditions.push(`severity = ANY(${pushParam(query.severities)}::text[])`)
  }
  if (query.projectId) {
    conditions.push(`project_id = ${pushParam(query.projectId)}`)
  }
  if (query.threadId) {
    conditions.push(`thread_id = ${pushParam(query.threadId)}`)
  }

  const limitParam = pushParam(limit + 1)
  const { rows } = await pool.query(
    `SELECT *
     FROM platform_signals
     WHERE ${conditions.join(' AND ')}
     ORDER BY seq ASC
     LIMIT ${limitParam}`,
    params,
  )

  const hasMore = rows.length > limit
  const pageRows = hasMore ? rows.slice(0, limit) : rows
  const signals = pageRows.map(mapPlatformSignalRow)
  const lastSeq = signals.length > 0 ? signals[signals.length - 1]!.seq : afterSeq

  return {
    signals,
    lastSeq,
    hasMore,
  }
}

export async function ackPlatformSignal(
  pool: Pool,
  signalId: string,
  rawBody: unknown,
  options: { defaultActorId?: string; eventsBus?: EventEmitter; callerAuth?: SignalCallerAuth } = {},
): Promise<AckPlatformSignalResponse> {
  if (options.callerAuth === 'bridge') {
    throw new HttpError(
      403,
      'operator_forbidden',
      'BRIDGE_TOKEN callers cannot acknowledge or resolve platform signals',
    )
  }
  const parsed = AckPlatformSignalRequestSchema.parse(rawBody)
  await ensureSignalBusSchema(pool)

  const actorId =
    cleanOptionalId(parsed.actorId, 128) ??
    cleanOptionalId(options.defaultActorId, 128) ??
    'bridge'

  const noteRes =
    parsed.note !== undefined && parsed.note.trim() !== ''
      ? sanitizeFeedbackText(parsed.note, { maxChars: 500 })
      : null
  const safeNote = noteRes ? (noteRes.text || '[REDACTED]') : null

  const txRes = await withTransaction(pool, async (client) => {
    const existingRes = await client.query(
      `SELECT * FROM platform_signals WHERE id = $1 FOR UPDATE`,
      [signalId],
    )
    const row = existingRes.rows[0]
    if (!row) {
      throw new HttpError(404, 'signal_not_found', `Platform signal not found: ${signalId}`)
    }

    const currentStatus = String(row.status) as PlatformSignalStatus
    const targetStatus = parsed.status

    // Monotonic transition: pending -> acked -> resolved or pending -> resolved.
    // Downgrading resolved -> acked, or repeating same status, is an idempotent no-op.
    if (
      currentStatus === 'resolved' ||
      (currentStatus === 'acked' && targetStatus === 'acked')
    ) {
      return { signal: mapPlatformSignalRow(row), changed: false }
    }

    if (targetStatus === 'acked') {
      const updated = await client.query(
        `UPDATE platform_signals
         SET status = 'acked',
             acked_by = $2,
             acked_at = date_trunc('milliseconds', NOW()),
             ack_note = COALESCE($3, ack_note),
             updated_at = date_trunc('milliseconds', NOW())
         WHERE id = $1
         RETURNING *`,
        [signalId, actorId, safeNote],
      )
      return { signal: mapPlatformSignalRow(updated.rows[0]!), changed: true }
    }

    // targetStatus === 'resolved' (from 'pending' or 'acked')
    const updated = await client.query(
      `UPDATE platform_signals
       SET status = 'resolved',
           acked_by = COALESCE(acked_by, $2),
           acked_at = COALESCE(acked_at, date_trunc('milliseconds', NOW())),
           resolved_by = $2,
           resolved_at = date_trunc('milliseconds', NOW()),
           ack_note = COALESCE($3, ack_note),
           updated_at = date_trunc('milliseconds', NOW())
       WHERE id = $1
       RETURNING *`,
      [signalId, actorId, safeNote],
    )
    return { signal: mapPlatformSignalRow(updated.rows[0]!), changed: true }
  })

  if (txRes.changed) {
    emitPlatformSignalUpdatedLive(pool, txRes.signal, options.eventsBus)
  }

  return {
    ok: true,
    signal: txRes.signal,
    changed: txRes.changed,
  }
}
