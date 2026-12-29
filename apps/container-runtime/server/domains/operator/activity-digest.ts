// 1-Second Customer Activity Digest aggregator (`GET /api/operator/v1/activity/digest`).
// Read-only batched SQL (zero N+1), noise-filtered customer turns, friction hints & methodology adoption.
import type { Pool } from 'pg'
import { OPERATOR_CONTROL_PLANE_SCHEMA_VERSION } from '@agentrouter-top/container-protocol'
import { toIso } from '../shared/mappers.ts'

export interface OperatorActivityDigestQuery { hours?: number; projectId?: string; subject?: string; limit?: number; maxMessagesPerProject?: number }

export interface OperatorActivityDigestEnvelope { containerId: string; appId: string }
export interface OperatorActivityDigestCustomerTurn { seq: number; createdAt: string; preview: string; hasAttachment: boolean }
export interface OperatorActivityDigestDeliverableFile { path: string; updatedAt: string; versionNum: number }
export interface OperatorActivityDigestRating {
  id: string; rating: number; createdAt: string; category: string; severity: string; isLowRating: boolean; comment?: string
}
export interface OperatorActivityDigestOpenSignal {
  seq: number; id: string; topic: string; severity: string; status: string; title: string; createdAt: string
}
export type OperatorActivityDigestFrictionHint =
  | 'low_rating_in_window'
  | 'high_revision_churn'
  | 'empty_asr_or_voice_issue'
  | 'pending_high_severity_feedback'

export interface OperatorActivityDigestProject {
  projectId: string
  title: string
  subject: string
  status: string
  collaborationMode: 'chat_first' | 'autonomous'
  updatedAt: string
  lastActivityAt: string
  customerTurns: OperatorActivityDigestCustomerTurn[]
  deliverables: { countInWindow: number; latestVersionLabel?: string; latestFiles: OperatorActivityDigestDeliverableFile[] }
  feedbackAndFriction: { ratings: OperatorActivityDigestRating[]; openSignals: OperatorActivityDigestOpenSignal[]; frictionHints: OperatorActivityDigestFrictionHint[] }
  methodologyAdoption: {
    collaborationMode: 'chat_first' | 'autonomous'; hasDocCiConfig: boolean; hasDocProjectManifest: boolean;
    hasVaultLinks: boolean; hasFactsLedger: boolean; boundPersonaCount: number; officeVerifyCountInWindow: number
  }
}

export interface OperatorActivityDigestResponse {
  schemaVersion: typeof OPERATOR_CONTROL_PLANE_SCHEMA_VERSION
  generatedAt: string
  containerId: string
  appId: string
  windowHours: number
  since: string
  filters: { projectId: string | null; subject: string | null; limit: number; maxMessagesPerProject: number }
  summary: {
    windowHours: number; activeProjectCount: number; totalCustomerTurns: number; totalDeliverablesPublished: number;
    lowRatingCount: number; pendingFeedbackCount: number; projectsWithDocCi: number; projectsInChatFirst: number
  }
  projects: OperatorActivityDigestProject[]
}

const HIGH_SIGNAL_TOPICS = new Set(['user.feedback', 'platform.thread_message', 'owner.iteration_request'])
const NOISE_MARKER_RE = /^(trace|turn_trace|whisper|heartbeat|ping|pong|keepalive|telemetry|status_ping|subagent_tree)$/i
const NOISE_PREFIX_RE = /^(?:<whisper\b|\[(?:whisper|heartbeat|trace|turn_trace)\])/i
const VOICE_ASR_ISSUE_RE = /\b(?:empty[_\s-]?asr|voice_transcribe_empty|asr[_\s-]?(?:fail|failed|empty|error)|no[_\s-]?speech)\b|语音识别失败|转写为空/i
const MAX_PREVIEW_LEN = 240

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

function sanitizePreview(raw: string): string {
  const cleaned = raw.replace(/[\x00-\x1f\x7f]+/g, ' ').replace(/\s+/g, ' ').trim()
  return cleaned.length <= MAX_PREVIEW_LEN ? cleaned : `${cleaned.slice(0, MAX_PREVIEW_LEN - 3).trimEnd()}...`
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
  return { seq, createdAt, preview, hasAttachment }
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

  // 1. Optional feedback rows in window
  const fbParams: unknown[] = [sinceIso]
  const fbWhere = ['created_at >= $1::timestamptz', 'project_id IS NOT NULL']
  if (projectIdFilter) { fbParams.push(projectIdFilter); fbWhere.push(`project_id = $${fbParams.length}`) }
  const feedbackRowsInWindow = await queryOptionalRows(
    pool,
    'platform_feedback',
    `SELECT id, project_id, category, severity, rating, trigger_source, summary, comment, created_at
     FROM platform_feedback WHERE ${fbWhere.join(' AND ')} ORDER BY created_at DESC`,
    fbParams,
  )
  const fbLastAtByProj = new Map<string, string>()
  for (const row of feedbackRowsInWindow) {
    const pid = String(row.project_id ?? '')
    if (!pid) continue
    const iso = toIso(row.created_at)
    if (!fbLastAtByProj.has(pid) || iso > fbLastAtByProj.get(pid)!) fbLastAtByProj.set(pid, iso)
  }

  // 2. Active projects in window (sorted by lastActivityAt DESC)
  const projParams: unknown[] = [sinceIso, [...fbLastAtByProj.keys()]]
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

  const activeProjects = candidateRows
    .map((r) => {
      const pid = String(r.id)
      const fbAt = fbLastAtByProj.get(pid)
      let lastActivityAt = toIso(r.last_activity_at)
      if (fbAt && fbAt > lastActivityAt) lastActivityAt = fbAt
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

  // 3. Batched enrichment (zero N+1 queries)
  const [customerEvs, delivEvs, sfRows, sigRows, personaRows, verifyRows, emptyAsrRows, failedMeetings] =
    projectIds.length === 0
      ? [[], [], [], [], [], [], [], []]
      : await Promise.all([
          pool.query(`SELECT project_id, seq, payload, created_at FROM project_events WHERE project_id = ANY($1::text[]) AND created_at >= $2::timestamptz AND actor_role = 'customer' ORDER BY seq DESC`, [projectIds, sinceIso]).then((r) => r.rows as Record<string, unknown>[]),
          pool.query(`SELECT project_id, seq, payload FROM project_events WHERE project_id = ANY($1::text[]) AND created_at >= $2::timestamptz AND payload->>'kind' = 'card' AND payload->'card'->>'type' = 'deliverable_bundle' ORDER BY seq DESC`, [projectIds, sinceIso]).then((r) => r.rows as Record<string, unknown>[]),
          pool.query(`SELECT project_id, area, path, version, version_num, updated_at, created_at FROM sandbox_files WHERE project_id = ANY($1::text[]) AND purged_at IS NULL AND deleted_at IS NULL ORDER BY updated_at DESC, created_at DESC`, [projectIds]).then((r) => r.rows as Record<string, unknown>[]),
          pool.query(`SELECT project_id, seq, id, topic, severity, status, title, summary, payload_json, created_at FROM platform_signals WHERE project_id = ANY($1::text[]) AND created_at >= $2::timestamptz ORDER BY seq DESC`, [projectIds, sinceIso]).then((r) => r.rows as Record<string, unknown>[]),
          queryOptionalRows(pool, 'persona_bindings', `SELECT target_id AS project_id, COUNT(*)::int AS cnt FROM persona_bindings WHERE target_type = 'project' AND target_id = ANY($1::text[]) GROUP BY target_id`, [projectIds]),
          queryOptionalRows(pool, 'office_verify_jobs', `SELECT project_id, mesh_signal_id FROM office_verify_jobs WHERE project_id = ANY($1::text[]) AND created_at >= $2::timestamptz`, [projectIds, sinceIso]),
          queryOptionalRows(pool, 'project_usage_reports', `SELECT project_id, COUNT(*)::int AS cnt FROM project_usage_reports WHERE project_id = ANY($1::text[]) AND created_at >= $2::timestamptz AND (runner = 'moss-asr' OR metadata->>'source' = 'voice_asr') AND COALESCE((metadata->>'textLen')::int, -1) = 0 GROUP BY project_id`, [projectIds, sinceIso]),
          queryOptionalRows(pool, 'meeting_sessions', `SELECT project_id, COUNT(*)::int AS cnt FROM meeting_sessions WHERE project_id = ANY($1::text[]) AND updated_at >= $2::timestamptz AND (status = 'failed' OR failed_chunk_count > 0 OR asr_paused_reason IS NOT NULL OR error_code IS NOT NULL) GROUP BY project_id`, [projectIds, sinceIso]),
        ])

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

  const voiceIssueProjs = new Set<string>()
  for (const row of [...emptyAsrRows, ...failedMeetings]) {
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

  // 4. Assemble per-project & top-level summary
  let totalCustomerTurns = 0, totalDeliverablesPublished = 0, lowRatingCount = 0
  let pendingFeedbackCount = 0, projectsWithDocCi = 0, projectsInChatFirst = 0

  const projects: OperatorActivityDigestProject[] = activeProjects.map((proj) => {
    const customerTurns = turnsByProj.get(proj.projectId) ?? []
    const countInWindow = delivCountByProj.get(proj.projectId) ?? 0
    const latestVersionLabel = latestVerByProj.get(proj.projectId) ?? fallbackVerByProj.get(proj.projectId)
    const latestFiles = latestFilesByProj.get(proj.projectId) ?? []
    const openSignals = openSignalsByProj.get(proj.projectId) ?? []
    const linkedFb = linkedFbByProj.get(proj.projectId) ?? new Set<string>()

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
    totalCustomerTurns += customerTurns.length
    totalDeliverablesPublished += countInWindow
    lowRatingCount += lowInProj
    pendingFeedbackCount += pendingSigs.length + unlinkedPendingFb
    if (meth.docCi) projectsWithDocCi += 1
    if (proj.collaborationMode === 'chat_first') projectsInChatFirst += 1

    return {
      ...proj,
      customerTurns,
      deliverables: { countInWindow, ...(latestVersionLabel ? { latestVersionLabel } : {}), latestFiles },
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
      windowHours, activeProjectCount: projects.length, totalCustomerTurns, totalDeliverablesPublished,
      lowRatingCount, pendingFeedbackCount, projectsWithDocCi, projectsInChatFirst,
    },
    projects,
  }
}
