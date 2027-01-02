// 1-Second Customer Activity Digest aggregator (`GET /api/operator/v1/activity/digest`).
// Read-only batched SQL (zero N+1), noise-filtered customer turns (including card/UI interactions),
// readable account names, WeChat/external ingest & mesh deliveries, usage runs, watch workers & friction hints.
import type { Pool } from 'pg'
import { OPERATOR_CONTROL_PLANE_SCHEMA_VERSION } from '@agentrouter-top/container-protocol'
import { toIso } from '../shared/mappers.ts'

export interface OperatorActivityDigestQuery {
  hours?: number
  projectId?: string
  subject?: string
  limit?: number
  maxMessagesPerProject?: number
}

export interface OperatorActivityDigestEnvelope {
  containerId: string
  appId: string
  executorOnlineTtlMs?: number
}

export interface OperatorActivityDigestCustomerTurn {
  seq: number
  createdAt: string
  preview: string
  hasAttachment: boolean
  turnKind?: 'text' | 'card_response' | 'ui_interaction'
}

export interface OperatorActivityDigestDeliverableFile {
  path: string
  updatedAt: string
  versionNum: number
}

export interface OperatorActivityDigestRating {
  id: string
  rating: number
  createdAt: string
  category: string
  severity: string
  isLowRating: boolean
  comment?: string
}

export interface OperatorActivityDigestOpenSignal {
  seq: number
  id: string
  topic: string
  severity: string
  status: string
  title: string
  createdAt: string
}

export type OperatorActivityDigestFrictionHint =
  | 'low_rating_in_window'
  | 'high_revision_churn'
  | 'empty_asr_or_voice_issue'
  | 'pending_high_severity_feedback'

export interface OperatorActivityDigestExternalActivity {
  batchesInWindow: number
  itemsInWindow: number
  failedBatches: number
  lastIngestAt?: string
  meshDeliveriesInWindow: number
  meshDeliveredCount: number
  meshAckedCount: number
  meshFailedCount: number
  latestMeshErrorCode?: string
  lastMeshAt?: string
  ownerSpaceFilesInWindow: number
  ownerUnpinnedBatchesInWindow: number
  ownerUnpinnedItemsInWindow: number
  ownerUnpinnedMeshDeliveriesInWindow: number
}

export interface OperatorActivityDigestUsage {
  runsInWindow: number
  totalBillableTokens: number
  models: string[]
  lastRunAt?: string
}

export interface OperatorActivityDigestWatchWorkers {
  online: number
  draining: number
  cooldown: number
  offline: number
  stale: number
  totalActiveRuns: number
  totalMaxConcurrency: number
}

export interface OperatorActivityDigestProject {
  projectId: string
  title: string
  subject: string
  accountName?: string
  status: string
  collaborationMode: 'chat_first' | 'autonomous'
  updatedAt: string
  lastActivityAt: string
  customerTurns: OperatorActivityDigestCustomerTurn[]
  deliverables: {
    countInWindow: number
    latestVersionLabel?: string
    latestFiles: OperatorActivityDigestDeliverableFile[]
  }
  externalActivity: OperatorActivityDigestExternalActivity
  usage: OperatorActivityDigestUsage
  feedbackAndFriction: {
    ratings: OperatorActivityDigestRating[]
    openSignals: OperatorActivityDigestOpenSignal[]
    frictionHints: OperatorActivityDigestFrictionHint[]
  }
  methodologyAdoption: {
    collaborationMode: 'chat_first' | 'autonomous'
    hasDocCiConfig: boolean
    hasDocProjectManifest: boolean
    hasVaultLinks: boolean
    hasFactsLedger: boolean
    boundPersonaCount: number
    officeVerifyCountInWindow: number
  }
}

export interface OperatorActivityDigestResponse {
  schemaVersion: typeof OPERATOR_CONTROL_PLANE_SCHEMA_VERSION
  generatedAt: string
  containerId: string
  appId: string
  windowHours: number
  since: string
  filters: {
    projectId: string | null
    subject: string | null
    limit: number
    maxMessagesPerProject: number
  }
  summary: {
    windowHours: number
    activeProjectCount: number
    totalCustomerTurns: number
    totalDeliverablesPublished: number
    lowRatingCount: number
    pendingFeedbackCount: number
    projectsWithDocCi: number
    projectsInChatFirst: number
    externalIngestBatches: number
    externalIngestItems: number
    meshDeliveriesTotal: number
    meshDeliveriesDelivered: number
    meshDeliveriesAcked: number
    meshDeliveriesFailed: number
    spaceFilesInWindow: number
    totalRunsInWindow: number
    totalBillableTokensInWindow: number
  }
  watchWorkers: OperatorActivityDigestWatchWorkers
  projects: OperatorActivityDigestProject[]
}

const HIGH_SIGNAL_TOPICS = new Set(['user.feedback', 'platform.thread_message', 'owner.iteration_request'])
const NOISE_MARKER_RE = /^(trace|turn_trace|whisper|heartbeat|ping|pong|keepalive|telemetry|status_ping|subagent_tree)$/i
const NOISE_PREFIX_RE = /^(?:<whisper\b|\[(?:whisper|heartbeat|trace|turn_trace)\])/i
const VOICE_ASR_ISSUE_RE = /\b(?:empty[_\s-]?asr|voice_transcribe_empty|asr[_\s-]?(?:fail|failed|empty|error)|no[_\s-]?speech)\b|语音识别失败|转写为空/i
const PERSONAL_ACCOUNT_SUFFIX_RE = /[（(]个人账户[）)]$/
const MAX_PREVIEW_LEN = 240
const DEFAULT_EXECUTOR_ONLINE_TTL_MS = 90_000

async function queryOptionalRows(pool: Pool, table: string, sql: string, params: unknown[]): Promise<Record<string, unknown>[]> {
  try {
    const exists = await pool.query(`SELECT to_regclass($1) IS NOT NULL AS ok`, [`public.${table}`])
    if (!exists.rows[0]?.ok) return []
    return (await pool.query(sql, params)).rows as Record<string, unknown>[]
  } catch (err) {
    const code = (err as { code?: string } | null)?.code
    const msg = err instanceof Error ? err.message : String(err)
    if (code === '42P01' || code === '42703' || /does not exist/i.test(msg)) return []
    throw err
  }
}

function pushToMap<K, V>(map: Map<K, V[]>, key: K, value: V): void {
  const arr = map.get(key)
  if (arr) arr.push(value)
  else map.set(key, [value])
}

function bumpMaxIso(map: Map<string, string>, key: string, iso: string): void {
  if (!key || !iso) return
  const prev = map.get(key)
  if (!prev || iso > prev) map.set(key, iso)
}

function sanitizePreview(raw: string): string {
  const cleaned = raw.replace(/[\x00-\x1f\x7f]+/g, ' ').replace(/\s+/g, ' ').trim()
  return cleaned.length <= MAX_PREVIEW_LEN ? cleaned : `${cleaned.slice(0, MAX_PREVIEW_LEN - 3).trimEnd()}...`
}

function normalizeAccountDisplayName(raw: unknown): string | undefined {
  if (typeof raw !== 'string') return undefined
  const trimmed = raw.trim()
  if (!trimmed) return undefined
  const stripped = trimmed.replace(PERSONAL_ACCOUNT_SUFFIX_RE, '').trim()
  return stripped || trimmed
}

function isJsonNoisePayload(trimmed: string): boolean {
  if (!trimmed.startsWith('{') || !trimmed.endsWith('}')) return false
  let parsed: unknown
  try { parsed = JSON.parse(trimmed) } catch { return false }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return false
  const obj = parsed as Record<string, unknown>
  for (const k of ['type', 'kind', 'event', 'channel']) {
    if (typeof obj[k] === 'string' && NOISE_MARKER_RE.test(String(obj[k]).trim())) return true
  }
  const hasHuman = typeof obj.message === 'string' || typeof obj.text === 'string' || typeof obj.prompt === 'string'
  return !hasHuman && ('heartbeat' in obj || 'whisper' in obj || 'turnTrace' in obj || 'turn_trace' in obj || 'traceId' in obj)
}

export function extractCustomerTurnFromPayload(
  seq: number,
  createdAt: string,
  payload: unknown,
): OperatorActivityDigestCustomerTurn | null {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return null
  const p = payload as Record<string, unknown>

  if (p.kind === 'card_response') {
    const action = typeof p.action === 'string' && p.action.trim() ? p.action.trim() : 'respond'
    const comment = typeof p.comment === 'string' ? p.comment.trim() : ''
    const hasAttachment = Array.isArray(p.attachmentFileIds) && p.attachmentFileIds.length > 0
    const preview = sanitizePreview(comment ? `[card: ${action}] ${comment}` : `[card: ${action}]`)
    return { seq, createdAt, preview, hasAttachment, turnKind: 'card_response' }
  }

  if (p.kind === 'ui_interaction') {
    const action = typeof p.action === 'string' && p.action.trim() ? p.action.trim() : 'interact'
    const rawNote =
      typeof p.comment === 'string' && p.comment.trim()
        ? p.comment.trim()
        : typeof p.summary === 'string' && p.summary.trim()
          ? p.summary.trim()
          : ''
    const hasAttachment = Array.isArray(p.attachmentFileIds) && p.attachmentFileIds.length > 0
    const preview = sanitizePreview(rawNote ? `[ui: ${action}] ${rawNote}` : `[ui: ${action}]`)
    return { seq, createdAt, preview, hasAttachment, turnKind: 'ui_interaction' }
  }

  if (p.kind !== 'text') return null
  const meta = p.meta && typeof p.meta === 'object' && !Array.isArray(p.meta) ? (p.meta as Record<string, unknown>) : null
  if (meta) {
    if (meta.whisper === true || meta.trace === true || meta.heartbeat === true || meta.internal === true) return null
    for (const k of ['type', 'kind', 'event']) {
      if (typeof meta[k] === 'string' && NOISE_MARKER_RE.test(String(meta[k]).trim())) return null
    }
  }
  const rawBody = typeof p.body === 'string' ? p.body.trim() : ''
  const attachments = Array.isArray(p.attachments) ? p.attachments : []
  const hasAttachment = attachments.length > 0
  if (rawBody && (NOISE_PREFIX_RE.test(rawBody) || isJsonNoisePayload(rawBody))) return null
  if (!rawBody && !hasAttachment) return null
  let preview = sanitizePreview(rawBody)
  if (!preview && hasAttachment) {
    const first = attachments[0] as { filename?: unknown } | undefined
    const name = typeof first?.filename === 'string' ? first.filename.trim() : ''
    preview = sanitizePreview(name ? `[attachment: ${name}]` : '[attachment]')
  }
  return { seq, createdAt, preview, hasAttachment, turnKind: 'text' }
}

function getBasenameLower(rawPath: string): string {
  const norm = rawPath.replace(/\\/g, '/').replace(/\/+$/, '')
  const idx = norm.lastIndexOf('/')
  return (idx >= 0 ? norm.slice(idx + 1) : norm).toLowerCase()
}

export async function buildOperatorActivityDigest(
  pool: Pool,
  envCtx: OperatorActivityDigestEnvelope,
  query: OperatorActivityDigestQuery = {},
): Promise<OperatorActivityDigestResponse> {
  const windowHours = Math.max(1, Math.min(168, Math.floor(query.hours ?? 24)))
  const limit = Math.max(1, Math.min(100, Math.floor(query.limit ?? 20)))
  const maxMessagesPerProject = Math.max(1, Math.min(50, Math.floor(query.maxMessagesPerProject ?? 15)))
  const projectIdFilter = query.projectId?.trim() || null
  const subjectFilter = query.subject?.trim() || null
  const subjectLike = subjectFilter ? `%${subjectFilter.replace(/[\\%_]/g, (c) => `\\${c}`)}%` : null
  const sinceIso = new Date(Date.now() - windowHours * 3_600_000).toISOString()
  const onlineTtlMs = Math.max(10_000, Math.floor(envCtx.executorOnlineTtlMs ?? DEFAULT_EXECUTOR_ONLINE_TTL_MS))

  // 1. Window pre-scan across optional feedback, external ingest, mesh deliveries, space files & usage runs
  const fbParams: unknown[] = [sinceIso]
  const fbWhere = ['created_at >= $1::timestamptz', 'project_id IS NOT NULL']
  if (projectIdFilter) { fbParams.push(projectIdFilter); fbWhere.push(`project_id = $${fbParams.length}`) }

  const batchParams: unknown[] = [sinceIso]
  const batchWhere = ['(created_at >= $1::timestamptz OR updated_at >= $1::timestamptz)']
  if (projectIdFilter) { batchParams.push(projectIdFilter); batchWhere.push(`target_project_id = $${batchParams.length}`) }
  if (subjectLike) { batchParams.push(subjectLike); batchWhere.push(`owner_subject ILIKE $${batchParams.length} ESCAPE '\\'`) }

  const meshParams: unknown[] = [sinceIso]
  const meshWhere = ['(created_at >= $1::timestamptz OR updated_at >= $1::timestamptz)']
  if (projectIdFilter) { meshParams.push(projectIdFilter); meshWhere.push(`target_project_id = $${meshParams.length}`) }
  if (subjectLike) { meshParams.push(subjectLike); meshWhere.push(`owner_subject ILIKE $${meshParams.length} ESCAPE '\\'`) }

  const spaceParams: unknown[] = [sinceIso]
  const spaceWhere = [
    `scope = 'shared_customer'`,
    'owner_subject IS NOT NULL',
    '(created_at >= $1::timestamptz OR updated_at >= $1::timestamptz)',
  ]
  if (subjectLike) { spaceParams.push(subjectLike); spaceWhere.push(`owner_subject ILIKE $${spaceParams.length} ESCAPE '\\'`) }

  const usageWindowParams: unknown[] = [sinceIso]
  const usageWindowWhere = ['created_at >= $1::timestamptz']
  if (projectIdFilter) { usageWindowParams.push(projectIdFilter); usageWindowWhere.push(`project_id = $${usageWindowParams.length}`) }
  if (subjectLike) { usageWindowParams.push(subjectLike); usageWindowWhere.push(`subject ILIKE $${usageWindowParams.length} ESCAPE '\\'`) }

  const [feedbackRowsInWindow, ingestBatchRows, meshDeliveryRows, spaceFileWindowRows, usageWindowProjRows, watchWorkerRows] =
    await Promise.all([
      queryOptionalRows(
        pool,
        'platform_feedback',
        `SELECT id, project_id, category, severity, rating, trigger_source, summary, comment, created_at
         FROM platform_feedback WHERE ${fbWhere.join(' AND ')} ORDER BY created_at DESC`,
        fbParams,
      ),
      queryOptionalRows(
        pool,
        'external_ingest_batches',
        `SELECT id, owner_subject, target_project_id, status, item_count, receipt_sent_at, created_at, updated_at
         FROM external_ingest_batches WHERE ${batchWhere.join(' AND ')} ORDER BY GREATEST(updated_at, created_at) DESC`,
        batchParams,
      ),
      queryOptionalRows(
        pool,
        'mesh_deliveries',
        `SELECT id, target_project_id, owner_subject, status, delivered_at, acked_at, error_code, created_at, updated_at
         FROM mesh_deliveries WHERE ${meshWhere.join(' AND ')} ORDER BY GREATEST(updated_at, created_at) DESC`,
        meshParams,
      ),
      queryOptionalRows(
        pool,
        'space_files',
        `SELECT owner_subject, COUNT(*)::int AS cnt, MAX(GREATEST(updated_at, created_at)) AS last_at
         FROM space_files WHERE ${spaceWhere.join(' AND ')} GROUP BY owner_subject`,
        spaceParams,
      ),
      queryOptionalRows(
        pool,
        'project_usage_reports',
        `SELECT project_id, MAX(created_at) AS last_at
         FROM project_usage_reports WHERE ${usageWindowWhere.join(' AND ')} GROUP BY project_id`,
        usageWindowParams,
      ),
      queryOptionalRows(
        pool,
        'watch_workers',
        `SELECT worker_id, status, draining, active_runs,
                GREATEST(COALESCE(max_concurrency, 3), COALESCE(max_concurrent, 3), 1)::int AS max_cap,
                GREATEST(0, EXTRACT(EPOCH FROM (NOW() - last_heartbeat_at)) * 1000)::bigint AS age_ms
         FROM watch_workers`,
        [],
      ),
    ])

  const extraActivityAtByProj = new Map<string, string>()
  for (const row of feedbackRowsInWindow) {
    const pid = String(row.project_id ?? '')
    if (pid) bumpMaxIso(extraActivityAtByProj, pid, toIso(row.created_at))
  }
  for (const row of usageWindowProjRows) {
    const pid = String(row.project_id ?? '')
    if (pid) bumpMaxIso(extraActivityAtByProj, pid, toIso(row.last_at))
  }

  // Aggregate external ingest batches, mesh deliveries, and space files by project & owner
  const extByProj = new Map<string, {
    batchesInWindow: number
    itemsInWindow: number
    failedBatches: number
    lastIngestAt?: string
    meshDeliveriesInWindow: number
    meshDeliveredCount: number
    meshAckedCount: number
    meshFailedCount: number
    latestMeshErrorCode?: string
    lastMeshAt?: string
  }>()
  const getOrInitProjExt = (pid: string) => {
    let entry = extByProj.get(pid)
    if (!entry) {
      entry = {
        batchesInWindow: 0,
        itemsInWindow: 0,
        failedBatches: 0,
        meshDeliveriesInWindow: 0,
        meshDeliveredCount: 0,
        meshAckedCount: 0,
        meshFailedCount: 0,
      }
      extByProj.set(pid, entry)
    }
    return entry
  }

  const unpinnedByOwner = new Map<string, {
    batches: number
    items: number
    meshDeliveries: number
    lastAt: string
  }>()
  const bumpOwnerUnpinned = (owner: string, iso: string) => {
    let entry = unpinnedByOwner.get(owner)
    if (!entry) {
      entry = { batches: 0, items: 0, meshDeliveries: 0, lastAt: iso }
      unpinnedByOwner.set(owner, entry)
    } else if (iso > entry.lastAt) {
      entry.lastAt = iso
    }
    return entry
  }

  let externalIngestBatches = 0
  let externalIngestItems = 0
  for (const row of ingestBatchRows) {
    const items = Math.max(0, Number(row.item_count ?? 0))
    const status = String(row.status ?? '')
    const ts = toIso(row.updated_at ?? row.created_at)
    const pid = row.target_project_id ? String(row.target_project_id) : ''
    const owner = String(row.owner_subject ?? '')
    externalIngestBatches += 1
    externalIngestItems += items
    if (pid) {
      const e = getOrInitProjExt(pid)
      e.batchesInWindow += 1
      e.itemsInWindow += items
      if (status === 'failed') e.failedBatches += 1
      if (!e.lastIngestAt || ts > e.lastIngestAt) e.lastIngestAt = ts
      bumpMaxIso(extraActivityAtByProj, pid, ts)
    } else if (owner) {
      const u = bumpOwnerUnpinned(owner, ts)
      u.batches += 1
      u.items += items
    }
  }

  let meshDeliveriesTotal = 0
  let meshDeliveriesDelivered = 0
  let meshDeliveriesAcked = 0
  let meshDeliveriesFailed = 0
  for (const row of meshDeliveryRows) {
    const status = String(row.status ?? 'pending')
    const errCode = typeof row.error_code === 'string' && row.error_code.trim() ? row.error_code.trim() : undefined
    const isFailed = status === 'dropped' || status === 'deferred_quota' || Boolean(errCode)
    const ts = toIso(row.acked_at ?? row.delivered_at ?? row.updated_at ?? row.created_at)
    const pid = row.target_project_id ? String(row.target_project_id) : ''
    const owner = String(row.owner_subject ?? '')

    meshDeliveriesTotal += 1
    if (status === 'acked') meshDeliveriesAcked += 1
    else if (status === 'delivered') meshDeliveriesDelivered += 1
    if (isFailed) meshDeliveriesFailed += 1

    if (pid) {
      const e = getOrInitProjExt(pid)
      e.meshDeliveriesInWindow += 1
      if (status === 'acked') e.meshAckedCount += 1
      else if (status === 'delivered') e.meshDeliveredCount += 1
      if (isFailed) e.meshFailedCount += 1
      if (errCode && !e.latestMeshErrorCode) e.latestMeshErrorCode = errCode
      if (!e.lastMeshAt || ts > e.lastMeshAt) e.lastMeshAt = ts
      bumpMaxIso(extraActivityAtByProj, pid, ts)
    } else if (owner) {
      const u = bumpOwnerUnpinned(owner, ts)
      u.meshDeliveries += 1
    }
  }

  const spaceFilesByOwner = new Map<string, number>()
  let spaceFilesInWindow = 0
  for (const row of spaceFileWindowRows) {
    const owner = String(row.owner_subject ?? '')
    const cnt = Math.max(0, Number(row.cnt ?? 0))
    const ts = toIso(row.last_at)
    if (!owner || cnt <= 0) continue
    spaceFilesByOwner.set(owner, cnt)
    spaceFilesInWindow += cnt
    bumpOwnerUnpinned(owner, ts)
  }

  // 2. Active projects in window (sorted by lastActivityAt DESC)
  const extraActiveProjectIds = [...extraActivityAtByProj.keys()]
  const projParams: unknown[] = [sinceIso, extraActiveProjectIds]
  const projWhere = ['p.purged_at IS NULL']
  if (projectIdFilter) { projParams.push(projectIdFilter); projWhere.push(`p.id = $${projParams.length}`) }
  if (subjectLike) { projParams.push(subjectLike); projWhere.push(`p.subject ILIKE $${projParams.length} ESCAPE '\\'`) }
  const candidateRows = (
    await pool.query(
      `WITH ev AS (SELECT project_id, MAX(created_at) AS last_at FROM project_events WHERE created_at >= $1::timestamptz GROUP BY project_id),
            sf AS (SELECT project_id, MAX(updated_at) AS last_at FROM sandbox_files WHERE purged_at IS NULL AND deleted_at IS NULL AND updated_at >= $1::timestamptz GROUP BY project_id),
            sig AS (SELECT project_id, MAX(created_at) AS last_at FROM platform_signals WHERE project_id IS NOT NULL AND created_at >= $1::timestamptz GROUP BY project_id)
       SELECT p.id, p.title, p.subject, p.status, p.collaboration_mode, p.updated_at,
              GREATEST(p.updated_at, COALESCE(ev.last_at, p.updated_at), COALESCE(sf.last_at, p.updated_at), COALESCE(sig.last_at, p.updated_at)) AS last_activity_at
       FROM projects p
       LEFT JOIN ev ON ev.project_id = p.id LEFT JOIN sf ON sf.project_id = p.id LEFT JOIN sig ON sig.project_id = p.id
       WHERE ${projWhere.join(' AND ')}
         AND (p.updated_at >= $1::timestamptz OR ev.last_at IS NOT NULL OR sf.last_at IS NOT NULL OR sig.last_at IS NOT NULL OR p.id = ANY($2::text[]))`,
      projParams,
    )
  ).rows as Record<string, unknown>[]

  // Ensure owners with unpinned WeChat/space_files activity who have no other project in window still surface
  const seenSubjects = new Set(candidateRows.map((r) => String(r.subject ?? '')))
  const unpinnedOnlySubjects = [...unpinnedByOwner.keys()].filter((s) => !seenSubjects.has(s))
  if (unpinnedOnlySubjects.length > 0 && !projectIdFilter) {
    const unpParams: unknown[] = [unpinnedOnlySubjects]
    const unpWhere = ['purged_at IS NULL', 'subject = ANY($1::text[])']
    if (subjectLike) { unpParams.push(subjectLike); unpWhere.push(`subject ILIKE $${unpParams.length} ESCAPE '\\'`) }
    const unpRows = (
      await pool.query(
        `SELECT DISTINCT ON (subject) id, title, subject, status, collaboration_mode, updated_at, updated_at AS last_activity_at
         FROM projects
         WHERE ${unpWhere.join(' AND ')}
         ORDER BY subject, archived_at IS NOT NULL ASC, updated_at DESC`,
        unpParams,
      )
    ).rows as Record<string, unknown>[]
    for (const r of unpRows) {
      const subj = String(r.subject ?? '')
      const ownerLast = unpinnedByOwner.get(subj)?.lastAt
      if (ownerLast) bumpMaxIso(extraActivityAtByProj, String(r.id), ownerLast)
      candidateRows.push(r)
    }
  }

  const activeProjects = candidateRows
    .map((r) => {
      const pid = String(r.id)
      const extraAt = extraActivityAtByProj.get(pid)
      let lastActivityAt = toIso(r.last_activity_at)
      if (extraAt && extraAt > lastActivityAt) lastActivityAt = extraAt
      return {
        projectId: pid,
        title: String(r.title ?? ''),
        subject: String(r.subject ?? ''),
        status: String(r.status ?? 'in_progress'),
        collaborationMode: (String(r.collaboration_mode ?? '').trim() === 'chat_first' ? 'chat_first' : 'autonomous') as 'chat_first' | 'autonomous',
        updatedAt: toIso(r.updated_at),
        lastActivityAt,
      }
    })
    .sort((a, b) => (b.lastActivityAt > a.lastActivityAt ? 1 : b.lastActivityAt < a.lastActivityAt ? -1 : 0))
    .slice(0, limit)

  const projectIds = activeProjects.map((p) => p.projectId)
  const activeSubjects = [...new Set(activeProjects.map((p) => p.subject).filter(Boolean))]

  // 3. Batched enrichment (zero N+1 queries)
  const [customerEvs, delivEvs, sfRows, sigRows, personaRows, verifyRows, usageReportRows, failedMeetings, billingAcctRows, customerAcctRows] =
    projectIds.length === 0
      ? [[], [], [], [], [], [], [], [], [], []]
      : await Promise.all([
          pool.query(`SELECT project_id, seq, payload, created_at FROM project_events WHERE project_id = ANY($1::text[]) AND created_at >= $2::timestamptz AND actor_role = 'customer' ORDER BY seq DESC`, [projectIds, sinceIso]).then((r) => r.rows as Record<string, unknown>[]),
          pool.query(`SELECT project_id, seq, payload FROM project_events WHERE project_id = ANY($1::text[]) AND created_at >= $2::timestamptz AND payload->>'kind' = 'card' AND payload->'card'->>'type' = 'deliverable_bundle' ORDER BY seq DESC`, [projectIds, sinceIso]).then((r) => r.rows as Record<string, unknown>[]),
          pool.query(`SELECT project_id, area, path, version, version_num, updated_at, created_at FROM sandbox_files WHERE project_id = ANY($1::text[]) AND purged_at IS NULL AND deleted_at IS NULL ORDER BY updated_at DESC, created_at DESC`, [projectIds]).then((r) => r.rows as Record<string, unknown>[]),
          pool.query(`SELECT project_id, seq, id, topic, severity, status, title, summary, payload_json, created_at FROM platform_signals WHERE project_id = ANY($1::text[]) AND created_at >= $2::timestamptz ORDER BY seq DESC`, [projectIds, sinceIso]).then((r) => r.rows as Record<string, unknown>[]),
          queryOptionalRows(pool, 'persona_bindings', `SELECT target_id AS project_id, COUNT(*)::int AS cnt FROM persona_bindings WHERE target_type = 'project' AND target_id = ANY($1::text[]) GROUP BY target_id`, [projectIds]),
          queryOptionalRows(pool, 'office_verify_jobs', `SELECT project_id, mesh_signal_id FROM office_verify_jobs WHERE project_id = ANY($1::text[]) AND created_at >= $2::timestamptz`, [projectIds, sinceIso]),
          queryOptionalRows(pool, 'project_usage_reports', `SELECT project_id, runner, model, billable_tokens, metadata, created_at FROM project_usage_reports WHERE project_id = ANY($1::text[]) AND created_at >= $2::timestamptz ORDER BY created_at DESC`, [projectIds, sinceIso]),
          queryOptionalRows(pool, 'meeting_sessions', `SELECT project_id, COUNT(*)::int AS cnt FROM meeting_sessions WHERE project_id = ANY($1::text[]) AND updated_at >= $2::timestamptz AND (status = 'failed' OR failed_chunk_count > 0 OR asr_paused_reason IS NOT NULL OR error_code IS NOT NULL) GROUP BY project_id`, [projectIds, sinceIso]),
          activeSubjects.length > 0
            ? queryOptionalRows(pool, 'billing_accounts', `SELECT owner_subject, name FROM billing_accounts WHERE type = 'personal' AND owner_subject = ANY($1::text[])`, [activeSubjects])
            : Promise.resolve([]),
          activeSubjects.length > 0
            ? queryOptionalRows(pool, 'customer_accounts', `SELECT subject, display_name, username FROM customer_accounts WHERE subject = ANY($1::text[])`, [activeSubjects])
            : Promise.resolve([]),
        ])

  // Build readable accountName map (`customer_accounts.display_name` > `billing_accounts.name` > `customer_accounts.username`)
  const accountNameBySubject = new Map<string, string>()
  for (const row of billingAcctRows) {
    const subj = String(row.owner_subject ?? '')
    const name = normalizeAccountDisplayName(row.name)
    if (subj && name) accountNameBySubject.set(subj, name)
  }
  for (const row of customerAcctRows) {
    const subj = String(row.subject ?? '')
    if (!subj) continue
    const disp = normalizeAccountDisplayName(row.display_name)
    const uname = normalizeAccountDisplayName(row.username)
    if (disp) accountNameBySubject.set(subj, disp)
    else if (uname && !accountNameBySubject.has(subj)) accountNameBySubject.set(subj, uname)
  }

  const turnsByProj = new Map<string, OperatorActivityDigestCustomerTurn[]>()
  for (const row of customerEvs) {
    const pid = String(row.project_id)
    if ((turnsByProj.get(pid)?.length ?? 0) >= maxMessagesPerProject) continue
    const turn = extractCustomerTurnFromPayload(Number(row.seq), toIso(row.created_at), row.payload)
    if (turn) pushToMap(turnsByProj, pid, turn)
  }
  for (const list of turnsByProj.values()) list.reverse()

  const delivCountByProj = new Map<string, number>()
  const latestVerByProj = new Map<string, string>()
  for (const row of delivEvs) {
    const pid = String(row.project_id)
    delivCountByProj.set(pid, (delivCountByProj.get(pid) ?? 0) + 1)
    if (!latestVerByProj.has(pid)) {
      const ver = String((row.payload as { card?: { version?: unknown } } | null)?.card?.version ?? '').trim()
      if (ver) latestVerByProj.set(pid, ver)
    }
  }

  const latestFilesByProj = new Map<string, OperatorActivityDigestDeliverableFile[]>()
  const fallbackVerByProj = new Map<string, string>()
  const methByProj = new Map<string, { docCi: boolean; manifest: boolean; vault: boolean; facts: boolean }>()
  for (const row of sfRows) {
    const pid = String(row.project_id)
    const filePath = String(row.path ?? '')
    const base = getBasenameLower(filePath)
    const flags = methByProj.get(pid) ?? { docCi: false, manifest: false, vault: false, facts: false }
    if (base === '.docci.json' || base === '.doc-ci.json') flags.docCi = true
    if (base === 'doc-project.json') flags.manifest = true
    if (base === 'vault-links.json') flags.vault = true
    if (base === 'facts-ledger.json' || base === 'facts.json') flags.facts = true
    methByProj.set(pid, flags)
    if (String(row.area) === 'deliverables') {
      const files = latestFilesByProj.get(pid) ?? []
      if (files.length < 10) {
        files.push({ path: filePath, updatedAt: toIso(row.updated_at ?? row.created_at), versionNum: Math.max(1, Number(row.version_num ?? 1)) })
        latestFilesByProj.set(pid, files)
      }
      if (!fallbackVerByProj.has(pid) && typeof row.version === 'string' && row.version.trim()) fallbackVerByProj.set(pid, row.version.trim())
    }
  }

  const personaCountByProj = new Map<string, number>()
  for (const row of personaRows) personaCountByProj.set(String(row.project_id), Math.max(0, Number(row.cnt ?? 0)))

  const verifyCountByProj = new Map<string, number>()
  const linkedVerifySigIds = new Set<string>()
  for (const row of verifyRows) {
    const pid = String(row.project_id)
    verifyCountByProj.set(pid, (verifyCountByProj.get(pid) ?? 0) + 1)
    if (typeof row.mesh_signal_id === 'string' && row.mesh_signal_id) linkedVerifySigIds.add(row.mesh_signal_id)
  }

  // Aggregate usage runs + empty ASR friction from the single project_usage_reports query
  const voiceIssueProjs = new Set<string>()
  const usageByProj = new Map<string, { runsInWindow: number; totalBillableTokens: number; models: Set<string>; lastRunAt?: string }>()
  for (const row of usageReportRows) {
    const pid = String(row.project_id)
    const runner = typeof row.runner === 'string' ? row.runner.trim() : ''
    const model = typeof row.model === 'string' ? row.model.trim() : ''
    const meta = row.metadata && typeof row.metadata === 'object' && !Array.isArray(row.metadata)
      ? (row.metadata as Record<string, unknown>)
      : {}
    const isVoiceAsr = runner === 'moss-asr' || meta.source === 'voice_asr'
    if (isVoiceAsr && Number(meta.textLen ?? -1) === 0) {
      voiceIssueProjs.add(pid)
    }
    let u = usageByProj.get(pid)
    if (!u) {
      u = { runsInWindow: 0, totalBillableTokens: 0, models: new Set<string>() }
      usageByProj.set(pid, u)
    }
    u.runsInWindow += 1
    u.totalBillableTokens += Math.max(0, Number(row.billable_tokens ?? 0))
    if (model) u.models.add(model)
    const createdIso = toIso(row.created_at)
    if (!u.lastRunAt || createdIso > u.lastRunAt) u.lastRunAt = createdIso
  }
  for (const row of failedMeetings) {
    if (Number(row.cnt ?? 0) > 0) voiceIssueProjs.add(String(row.project_id))
  }

  const openSignalsByProj = new Map<string, OperatorActivityDigestOpenSignal[]>()
  const linkedFbByProj = new Map<string, Set<string>>()
  for (const row of sigRows) {
    const pid = String(row.project_id)
    const sigId = String(row.id)
    const topic = String(row.topic ?? '')
    const status = String(row.status ?? 'pending')
    const title = String(row.title ?? '')
    if ((topic.startsWith('office.verify') || topic === 'office_verify') && !linkedVerifySigIds.has(sigId)) {
      verifyCountByProj.set(pid, (verifyCountByProj.get(pid) ?? 0) + 1)
      continue
    }
    if (VOICE_ASR_ISSUE_RE.test(title) || VOICE_ASR_ISSUE_RE.test(String(row.summary ?? ''))) voiceIssueProjs.add(pid)
    if (status === 'resolved' || !HIGH_SIGNAL_TOPICS.has(topic)) continue
    const pj = row.payload_json && typeof row.payload_json === 'object' ? (row.payload_json as Record<string, unknown>) : {}
    if (typeof pj.feedbackId === 'string' && pj.feedbackId) {
      const set = linkedFbByProj.get(pid) ?? new Set<string>()
      set.add(pj.feedbackId)
      linkedFbByProj.set(pid, set)
    }
    pushToMap(openSignalsByProj, pid, { seq: Number(row.seq), id: sigId, topic, severity: String(row.severity ?? 'medium'), status, title, createdAt: toIso(row.created_at) })
  }

  const activeSet = new Set(projectIds)
  const fbByProj = new Map<string, Record<string, unknown>[]>()
  for (const row of feedbackRowsInWindow) {
    const pid = String(row.project_id ?? '')
    if (activeSet.has(pid)) pushToMap(fbByProj, pid, row)
  }

  // Lightweight Watch Workers summary
  const watchWorkers: OperatorActivityDigestWatchWorkers = {
    online: 0,
    draining: 0,
    cooldown: 0,
    offline: 0,
    stale: 0,
    totalActiveRuns: 0,
    totalMaxConcurrency: 0,
  }
  for (const row of watchWorkerRows) {
    const rawStatus = String(row.status ?? 'offline')
    const isDraining = row.draining === true || rawStatus === 'draining'
    const ageMs = Math.max(0, Number(row.age_ms ?? 0))
    const stale = rawStatus !== 'offline' && ageMs > onlineTtlMs
    const activeRuns = Math.max(0, Number(row.active_runs ?? 0))
    const maxCap = Math.max(1, Number(row.max_cap ?? 3))
    if (stale) {
      watchWorkers.stale += 1
      watchWorkers.offline += 1
    } else if (rawStatus === 'offline') {
      watchWorkers.offline += 1
    } else if (rawStatus === 'cooldown') {
      watchWorkers.cooldown += 1
      watchWorkers.totalActiveRuns += activeRuns
    } else if (isDraining) {
      watchWorkers.draining += 1
      watchWorkers.totalActiveRuns += activeRuns
    } else {
      watchWorkers.online += 1
      watchWorkers.totalActiveRuns += activeRuns
      watchWorkers.totalMaxConcurrency += maxCap
    }
  }

  // 4. Assemble per-project & top-level summary
  let totalCustomerTurns = 0
  let totalDeliverablesPublished = 0
  let lowRatingCount = 0
  let pendingFeedbackCount = 0
  let projectsWithDocCi = 0
  let projectsInChatFirst = 0
  let totalRunsInWindow = 0
  let totalBillableTokensInWindow = 0

  const projects: OperatorActivityDigestProject[] = activeProjects.map((proj) => {
    const customerTurns = turnsByProj.get(proj.projectId) ?? []
    const countInWindow = delivCountByProj.get(proj.projectId) ?? 0
    const latestVersionLabel = latestVerByProj.get(proj.projectId) ?? fallbackVerByProj.get(proj.projectId)
    const latestFiles = latestFilesByProj.get(proj.projectId) ?? []
    const openSignals = openSignalsByProj.get(proj.projectId) ?? []
    const linkedFb = linkedFbByProj.get(proj.projectId) ?? new Set<string>()
    const accountName = accountNameBySubject.get(proj.subject)

    const ratings: OperatorActivityDigestRating[] = []
    let hasHighFb = false
    let unlinkedPendingFb = 0
    for (const fb of fbByProj.get(proj.projectId) ?? []) {
      const id = String(fb.id), severity = String(fb.severity ?? 'medium'), category = String(fb.category ?? 'ux_friction')
      const comment = typeof fb.comment === 'string' && fb.comment.trim() ? sanitizePreview(fb.comment) : undefined
      if (VOICE_ASR_ISSUE_RE.test(String(fb.summary ?? '')) || VOICE_ASR_ISSUE_RE.test(comment ?? '') || VOICE_ASR_ISSUE_RE.test(String(fb.trigger_source ?? ''))) {
        voiceIssueProjs.add(proj.projectId)
      }
      if (severity === 'blocker' || severity === 'high') hasHighFb = true
      const rawRating = fb.rating !== null && fb.rating !== undefined ? Number(fb.rating) : null
      if (rawRating !== null && Number.isFinite(rawRating)) {
        ratings.push({ id, rating: rawRating, createdAt: toIso(fb.created_at), category, severity, isLowRating: rawRating <= 2, ...(comment ? { comment } : {}) })
      }
      if (((rawRating !== null && rawRating <= 2) || severity === 'blocker' || severity === 'high') && !linkedFb.has(id)) unlinkedPendingFb += 1
    }

    const lowInProj = ratings.filter((r) => r.isLowRating).length
    const pendingSigs = openSignals.filter((s) => s.status === 'pending')
    const frictionHints: OperatorActivityDigestFrictionHint[] = []
    if (lowInProj > 0) frictionHints.push('low_rating_in_window')
    if (countInWindow >= 5) frictionHints.push('high_revision_churn')
    if (voiceIssueProjs.has(proj.projectId)) frictionHints.push('empty_asr_or_voice_issue')
    if (hasHighFb || pendingSigs.some((s) => s.severity === 'critical' || s.severity === 'high')) frictionHints.push('pending_high_severity_feedback')

    const meth = methByProj.get(proj.projectId) ?? { docCi: false, manifest: false, vault: false, facts: false }
    const projExt = extByProj.get(proj.projectId)
    const ownerUnp = unpinnedByOwner.get(proj.subject)
    const externalActivity: OperatorActivityDigestExternalActivity = {
      batchesInWindow: projExt?.batchesInWindow ?? 0,
      itemsInWindow: projExt?.itemsInWindow ?? 0,
      failedBatches: projExt?.failedBatches ?? 0,
      ...(projExt?.lastIngestAt ? { lastIngestAt: projExt.lastIngestAt } : {}),
      meshDeliveriesInWindow: projExt?.meshDeliveriesInWindow ?? 0,
      meshDeliveredCount: projExt?.meshDeliveredCount ?? 0,
      meshAckedCount: projExt?.meshAckedCount ?? 0,
      meshFailedCount: projExt?.meshFailedCount ?? 0,
      ...(projExt?.latestMeshErrorCode ? { latestMeshErrorCode: projExt.latestMeshErrorCode } : {}),
      ...(projExt?.lastMeshAt ? { lastMeshAt: projExt.lastMeshAt } : {}),
      ownerSpaceFilesInWindow: spaceFilesByOwner.get(proj.subject) ?? 0,
      ownerUnpinnedBatchesInWindow: ownerUnp?.batches ?? 0,
      ownerUnpinnedItemsInWindow: ownerUnp?.items ?? 0,
      ownerUnpinnedMeshDeliveriesInWindow: ownerUnp?.meshDeliveries ?? 0,
    }

    const projUsageRaw = usageByProj.get(proj.projectId)
    const usage: OperatorActivityDigestUsage = {
      runsInWindow: projUsageRaw?.runsInWindow ?? 0,
      totalBillableTokens: projUsageRaw?.totalBillableTokens ?? 0,
      models: projUsageRaw ? [...projUsageRaw.models].sort() : [],
      ...(projUsageRaw?.lastRunAt ? { lastRunAt: projUsageRaw.lastRunAt } : {}),
    }

    totalCustomerTurns += customerTurns.length
    totalDeliverablesPublished += countInWindow
    lowRatingCount += lowInProj
    pendingFeedbackCount += pendingSigs.length + unlinkedPendingFb
    if (meth.docCi) projectsWithDocCi += 1
    if (proj.collaborationMode === 'chat_first') projectsInChatFirst += 1
    totalRunsInWindow += usage.runsInWindow
    totalBillableTokensInWindow += usage.totalBillableTokens

    return {
      ...proj,
      ...(accountName ? { accountName } : {}),
      customerTurns,
      deliverables: { countInWindow, ...(latestVersionLabel ? { latestVersionLabel } : {}), latestFiles },
      externalActivity,
      usage,
      feedbackAndFriction: { ratings, openSignals, frictionHints },
      methodologyAdoption: {
        collaborationMode: proj.collaborationMode,
        hasDocCiConfig: meth.docCi,
        hasDocProjectManifest: meth.manifest,
        hasVaultLinks: meth.vault,
        hasFactsLedger: meth.facts,
        boundPersonaCount: personaCountByProj.get(proj.projectId) ?? 0,
        officeVerifyCountInWindow: verifyCountByProj.get(proj.projectId) ?? 0,
      },
    }
  })

  return {
    schemaVersion: OPERATOR_CONTROL_PLANE_SCHEMA_VERSION,
    generatedAt: new Date().toISOString(),
    containerId: envCtx.containerId,
    appId: envCtx.appId,
    windowHours,
    since: sinceIso,
    filters: { projectId: projectIdFilter, subject: subjectFilter, limit, maxMessagesPerProject },
    summary: {
      windowHours,
      activeProjectCount: projects.length,
      totalCustomerTurns,
      totalDeliverablesPublished,
      lowRatingCount,
      pendingFeedbackCount,
      projectsWithDocCi,
      projectsInChatFirst,
      externalIngestBatches,
      externalIngestItems,
      meshDeliveriesTotal,
      meshDeliveriesDelivered,
      meshDeliveriesAcked,
      meshDeliveriesFailed,
      spaceFilesInWindow,
      totalRunsInWindow,
      totalBillableTokensInWindow,
    },
    watchWorkers,
    projects,
  }
}
