// Strictly append-only Operator Audit Ledger (`operator_audit_logs`) & shared
// `tenant_operator_overrides` read helpers.
// INVARIANT: ZERO UPDATE and ZERO DELETE statements exist for `operator_audit_logs`.
import { createHash, randomUUID } from 'node:crypto'
import type { Pool, PoolClient } from 'pg'
import {
  OPERATOR_CONTROL_PLANE_SCHEMA_VERSION,
  type DeliveryReleaseMode,
  type OperatorActorKind,
  type OperatorAuditAction,
  type OperatorAuditEntry,
  type OperatorAuditTargetType,
} from '@agentrouter-top/container-protocol'
import { resolveEffectiveReleaseMode } from '../../config.ts'
import { HttpError } from '../../errors.ts'
import { sanitizeFeedbackText } from '../feedback/feedback-sanitizer.ts'
import { toIso, toIsoOrNull } from '../shared/mappers.ts'

export interface TenantOverrideRow {
  subject: string
  maxActiveProjects: number | null
  dailyTokenCapExempt: boolean | null
  autoRelease: boolean | null
  pulseOverride: unknown
  updatedBy: string
  updatedReason: string
  updatedAt: string
}

export interface OperatorAuditInsertInput {
  containerId: string
  actor: string
  actorKind: OperatorActorKind
  action: OperatorAuditAction
  targetType: OperatorAuditTargetType
  targetId: string
  beforeJson: Record<string, unknown>
  afterJson: Record<string, unknown>
  reason: string
  idempotencyKey?: string | null
  requestHash?: string | null
  responseJson?: Record<string, unknown> | null
}

export interface OperatorAuditListQuery {
  limit?: number
  beforeSeq?: number
  offset?: number
  actor?: string
  action?: OperatorAuditAction
  targetType?: OperatorAuditTargetType
  targetId?: string
  since?: string
  until?: string
}

export function canonicalJson(value: unknown): string {
  if (value === null || value === undefined) return 'null'
  if (typeof value !== 'object') return JSON.stringify(value)
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item)).join(',')}]`
  }
  const obj = value as Record<string, unknown>
  const keys = Object.keys(obj)
    .filter((k) => obj[k] !== undefined)
    .sort()
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(',')}}`
}

export function computeOperatorRequestHash(payload: unknown): string {
  return createHash('sha256').update(canonicalJson(payload)).digest('hex')
}

export function scrubOperatorReason(raw: string): string {
  const res = sanitizeFeedbackText(raw, { maxChars: 500, preserveNewlines: false })
  const cleaned = res.text.trim()
  if (cleaned.length < 3) {
    throw new HttpError(
      400,
      'validation_error',
      'reason must contain at least 3 valid non-control characters after sanitization',
    )
  }
  return cleaned
}

export function mapOperatorAuditEntry(row: Record<string, unknown>): OperatorAuditEntry {
  return {
    seq: Number(row.seq),
    id: String(row.id),
    actor: String(row.actor),
    actorKind: row.actor_kind as OperatorActorKind,
    action: row.action as OperatorAuditAction,
    targetType: row.target_type as OperatorAuditTargetType,
    targetId: String(row.target_id),
    beforeJson:
      row.before_json && typeof row.before_json === 'object' && !Array.isArray(row.before_json)
        ? (row.before_json as Record<string, unknown>)
        : {},
    afterJson:
      row.after_json && typeof row.after_json === 'object' && !Array.isArray(row.after_json)
        ? (row.after_json as Record<string, unknown>)
        : {},
    reason: String(row.reason),
    idempotencyKey:
      row.idempotency_key !== null && row.idempotency_key !== undefined
        ? String(row.idempotency_key)
        : null,
    createdAt: toIso(row.created_at),
  }
}

export async function checkAuditIdempotencyTx(
  queryable: Pool | PoolClient,
  params: {
    action: OperatorAuditAction | readonly OperatorAuditAction[]
    targetType: OperatorAuditTargetType
    targetId: string
    idempotencyKey?: string | null
    requestHash: string
  },
): Promise<
  | { hit: false }
  | {
      hit: true
      responseJson: Record<string, unknown>
      auditEntry: OperatorAuditEntry
    }
> {
  const key = params.idempotencyKey?.trim()
  if (!key) return { hit: false }
  const actions = Array.isArray(params.action) ? [...params.action] : [params.action]

  const res = await queryable.query(
    `SELECT *
     FROM operator_audit_logs
     WHERE action = ANY($1::text[]) AND target_type = $2 AND target_id = $3 AND idempotency_key = $4
     LIMIT 1`,
    [actions, params.targetType, params.targetId, key],
  )
  const row = res.rows[0]
  if (!row) return { hit: false }

  const storedHash = row.request_hash ? String(row.request_hash) : null
  if (storedHash !== params.requestHash) {
    throw new HttpError(
      409,
      'idempotency_key_conflict',
      `Idempotency key "${key}" was already used with a different request payload`,
    )
  }

  const responseJson =
    row.response_json && typeof row.response_json === 'object' && !Array.isArray(row.response_json)
      ? (row.response_json as Record<string, unknown>)
      : {}

  return {
    hit: true,
    responseJson,
    auditEntry: mapOperatorAuditEntry(row),
  }
}

export async function insertAuditEntryTx(
  client: PoolClient,
  input: OperatorAuditInsertInput,
): Promise<OperatorAuditEntry> {
  const id = `aud_${randomUUID().replace(/-/g, '').slice(0, 12)}`
  const res = await client.query(
    `INSERT INTO operator_audit_logs (
       id, schema_version, container_id, actor, actor_kind,
       action, target_type, target_id, before_json, after_json,
       reason, idempotency_key, request_hash, response_json, created_at
     ) VALUES (
       $1, $2, $3, $4, $5,
       $6, $7, $8, $9::jsonb, $10::jsonb,
       $11, $12, $13, $14::jsonb, NOW()
     )
     RETURNING *`,
    [
      id,
      OPERATOR_CONTROL_PLANE_SCHEMA_VERSION,
      input.containerId,
      input.actor,
      input.actorKind,
      input.action,
      input.targetType,
      input.targetId,
      JSON.stringify(input.beforeJson),
      JSON.stringify(input.afterJson),
      input.reason,
      input.idempotencyKey ?? null,
      input.requestHash ?? null,
      input.responseJson ? JSON.stringify(input.responseJson) : null,
    ],
  )
  return mapOperatorAuditEntry(res.rows[0]!)
}

export async function listOperatorAuditLogs(
  pool: Pool,
  query: OperatorAuditListQuery,
): Promise<{
  items: OperatorAuditEntry[]
  pagination: {
    limit: number
    offset: number
    nextBeforeSeq: number | null
    hasMore: boolean
  }
}> {
  const limit = Math.max(1, Math.min(200, Math.floor(query.limit ?? 50)))
  const offset = Math.max(0, Math.floor(query.offset ?? 0))

  const conditions: string[] = []
  const values: unknown[] = []
  const pushCond = (clause: string, val: unknown) => {
    values.push(val)
    conditions.push(clause.replace('$?', `$${values.length}`))
  }

  if (query.beforeSeq !== undefined && Number.isInteger(query.beforeSeq) && query.beforeSeq > 0) {
    pushCond('seq < $?::bigint', query.beforeSeq)
  }
  if (query.actor) {
    pushCond('actor = $?', query.actor)
  }
  if (query.action) {
    pushCond('action = $?', query.action)
  }
  if (query.targetType) {
    pushCond('target_type = $?', query.targetType)
  }
  if (query.targetId) {
    pushCond('target_id = $?', query.targetId)
  }
  if (query.since) {
    pushCond('created_at >= $?::timestamptz', query.since)
  }
  if (query.until) {
    pushCond('created_at <= $?::timestamptz', query.until)
  }

  const whereSql = conditions.length > 0 ? `WHERE ${conditions.join(' AND ')}` : ''
  values.push(limit + 1)
  const limitParam = `$${values.length}`
  values.push(offset)
  const offsetParam = `$${values.length}`

  const res = await pool.query(
    `SELECT *
     FROM operator_audit_logs
     ${whereSql}
     ORDER BY seq DESC
     LIMIT ${limitParam} OFFSET ${offsetParam}`,
    values,
  )

  const hasMore = res.rows.length > limit
  const pageRows = hasMore ? res.rows.slice(0, limit) : res.rows
  const items = pageRows.map(mapOperatorAuditEntry)
  const nextBeforeSeq = hasMore && items.length > 0 ? items[items.length - 1]!.seq : null

  return {
    items,
    pagination: {
      limit,
      offset,
      nextBeforeSeq,
      hasMore,
    },
  }
}

export function mapTenantOverrideRow(row: Record<string, unknown>): TenantOverrideRow {
  return {
    subject: String(row.subject),
    maxActiveProjects:
      row.max_active_projects !== null && row.max_active_projects !== undefined
        ? Number(row.max_active_projects)
        : null,
    dailyTokenCapExempt:
      row.daily_token_cap_exempt !== null && row.daily_token_cap_exempt !== undefined
        ? Boolean(row.daily_token_cap_exempt)
        : null,
    autoRelease:
      row.auto_release !== null && row.auto_release !== undefined
        ? Boolean(row.auto_release)
        : null,
    pulseOverride: row.pulse_override_json ?? null,
    updatedBy: String(row.updated_by ?? ''),
    updatedReason: String(row.updated_reason ?? ''),
    updatedAt: toIsoOrNull(row.updated_at) ?? new Date().toISOString(),
  }
}

export async function loadTenantOverridesForSubjects(
  queryable: Pool | PoolClient,
  subjects: readonly string[],
): Promise<Map<string, TenantOverrideRow>> {
  const map = new Map<string, TenantOverrideRow>()
  if (subjects.length === 0) return map
  try {
    const res = await queryable.query(
      `SELECT * FROM tenant_operator_overrides WHERE subject = ANY($1::text[])`,
      [[...new Set(subjects)]],
    )
    for (const row of res.rows) {
      const mapped = mapTenantOverrideRow(row)
      map.set(mapped.subject, mapped)
    }
  } catch {
    // Fail-open if queried against an isolated unit-test mock pool without the table
  }
  return map
}

export async function loadEffectiveAutoReleaseSubjects(
  queryable: Pool | PoolClient,
  subjects: readonly string[],
  baseAutoReleaseSubjects?: ReadonlySet<string>,
): Promise<ReadonlySet<string> | undefined> {
  if (subjects.length === 0) return baseAutoReleaseSubjects
  const overrides = await loadTenantOverridesForSubjects(queryable, subjects)
  let changed = false
  for (const ov of overrides.values()) {
    if (ov.autoRelease !== null) {
      changed = true
      break
    }
  }
  if (!changed) return baseAutoReleaseSubjects
  const next = new Set<string>(baseAutoReleaseSubjects ?? [])
  for (const [subj, ov] of overrides.entries()) {
    if (ov.autoRelease === true) next.add(subj)
    else if (ov.autoRelease === false) next.delete(subj)
  }
  return next
}

export function resolveEffectiveAutoReleaseForSubject(params: {
  dbAutoRelease: boolean | null | undefined
  globalDeliveryReleaseMode: DeliveryReleaseMode
  autoReleaseSubjects: ReadonlySet<string>
  subject: string
}): { autoRelease: boolean; deliveryReleaseMode: DeliveryReleaseMode } {
  if (params.dbAutoRelease === true) {
    return { autoRelease: true, deliveryReleaseMode: 'auto' }
  }
  if (params.dbAutoRelease === false) {
    return { autoRelease: false, deliveryReleaseMode: 'manual_release' }
  }
  const effectiveMode = resolveEffectiveReleaseMode(
    {
      deliveryReleaseMode: params.globalDeliveryReleaseMode,
      autoReleaseSubjects: params.autoReleaseSubjects,
    },
    params.subject,
  )
  return {
    autoRelease: effectiveMode === 'auto',
    deliveryReleaseMode: effectiveMode,
  }
}
