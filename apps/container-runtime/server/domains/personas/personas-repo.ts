// Local PG Parity Repository for Persona Registry & Comms Bindings (SPEC.md §3–§4).
// Enforces strict tenant/project isolation, append-only immutable versioning, and metadata-only
// Comms Bus signal emission (ZERO raw body_md leakage).
import type { EventEmitter } from 'node:events'
import type { Pool } from 'pg'
import {
  containsSecretMaterial,
  type BridgePersonaBindRequest,
  type BridgePersonaUpsertRequest,
  type PersonaBinding,
  type PersonaDiff,
  type PersonaProfile,
  type PersonaProposal,
  type PersonaRelation,
  type PersonaScope,
  type PersonaTargetType,
  type PersonaVersion,
  type PersonaVersionSummary,
  type PersonaVertical,
  type ResolvedPersonaBinding,
} from '@agentrouter-top/container-protocol'
import { withTransaction } from '../../db.ts'
import { HttpError } from '../../errors.ts'
import {
  emitPlatformSignalLive,
  ensureSignalBusSchema,
  insertPlatformSignalTx,
} from '../signals/platform-signals-repo.ts'
import { ensurePersonasSchema } from './personas-schema.ts'
import {
  assertCleanMetadata,
  assertOwnedContact,
  assertOwnedThread,
  computeUnifiedLineDiff,
  enforceTargetScope,
  mapBindingRow,
  mapProfileRow,
  mapProposalRow,
  mapVersionRow,
  mapVersionSummaryRow,
  newPersonaPrefixedId,
  resolveReadableProfile,
  sanitizePersonaMarkdown,
  sanitizePersonaShortText,
  sanitizeProvenance,
} from './personas-sanitizer.ts'

export {
  assertOwnedContact,
  assertOwnedThread,
  computeUnifiedLineDiff,
  enforceTargetScope,
  sanitizePersonaMarkdown,
  sanitizePersonaShortText,
  sanitizeProvenance,
} from './personas-sanitizer.ts'

export interface ListPersonasLocalInput {
  subject: string
  projectId: string
  scope?: PersonaScope
  vertical?: PersonaVertical
  tag?: string
  q?: string
  includeArchived?: boolean
  limit?: number
}

export async function listPersonasLocal(
  pool: Pool,
  input: ListPersonasLocalInput,
): Promise<{ personas: PersonaProfile[]; total: number }> {
  await ensurePersonasSchema(pool)
  const limit = Math.max(1, Math.min(100, Math.floor(input.limit ?? 50)))
  const params: unknown[] = [input.subject, input.projectId]
  const push = (val: unknown): string => {
    params.push(val)
    return `$${params.length}`
  }

  const conditions: string[] = [
    `(
      (scope = 'platform' AND status = 'active')
      OR (scope = 'account' AND subject = $1)
      OR (scope = 'project' AND subject = $1 AND project_id = $2)
    )`,
  ]
  if (!input.includeArchived) conditions.push(`status = 'active'`)
  if (input.scope) conditions.push(`scope = ${push(input.scope)}`)
  if (input.vertical) conditions.push(`vertical = ${push(input.vertical)}`)
  if (input.tag) {
    if (containsSecretMaterial(input.tag)) {
      throw new HttpError(400, 'INVALID_REQUEST', 'tag filter must not contain secret material')
    }
    conditions.push(`${push(input.tag)} = ANY(tags)`)
  }
  if (input.q && input.q.trim().length > 0) {
    const p = push(`%${input.q.trim().replace(/[%_\\]/g, '\\$&')}%`)
    conditions.push(
      `(slug ILIKE ${p} ESCAPE '\\' OR display_name ILIKE ${p} ESCAPE '\\' OR summary ILIKE ${p} ESCAPE '\\')`,
    )
  }

  const { rows } = await pool.query(
    `SELECT * FROM persona_profiles
     WHERE ${conditions.join(' AND ')}
     ORDER BY CASE scope WHEN 'project' THEN 0 WHEN 'account' THEN 1 ELSE 2 END ASC, updated_at DESC, slug ASC
     LIMIT ${push(limit)}`,
    params,
  )
  const personas = rows.map(mapProfileRow)
  return { personas, total: personas.length }
}

export interface GetPersonaLocalInput {
  subject: string
  projectId: string
  idOrSlug: string
  version?: number
  includeVersions?: boolean
  diffFrom?: number
}

export async function getPersonaLocal(
  pool: Pool,
  input: GetPersonaLocalInput,
): Promise<{
  persona: PersonaProfile
  version: PersonaVersion
  versions?: PersonaVersionSummary[]
  diff?: PersonaDiff | null
}> {
  await ensurePersonasSchema(pool)
  const profile = await resolveReadableProfile(pool, input.subject, input.projectId, input.idOrSlug)
  if (!profile) {
    throw new HttpError(404, 'PERSONA_NOT_FOUND', `Persona not found: ${input.idOrSlug}`)
  }

  const targetVersionNum = input.version ?? profile.activeVersion
  const verRes = await pool.query(
    `SELECT * FROM persona_versions WHERE persona_id = $1 AND version = $2`,
    [profile.id, targetVersionNum],
  )
  if (!verRes.rows[0]) {
    throw new HttpError(
      404,
      'PERSONA_VERSION_NOT_FOUND',
      `Persona ${profile.slug} version v${targetVersionNum} not found`,
    )
  }
  const version = mapVersionRow(verRes.rows[0])

  let versions: PersonaVersionSummary[] | undefined
  if (input.includeVersions) {
    const listRes = await pool.query(
      `SELECT id, persona_id, version, sha256, change_summary, provenance_json, scrub_applied, created_by, created_at
       FROM persona_versions WHERE persona_id = $1 ORDER BY version DESC`,
      [profile.id],
    )
    versions = listRes.rows.map(mapVersionSummaryRow)
  }

  let diff: PersonaDiff | null | undefined
  if (input.diffFrom !== undefined) {
    const fromRes = await pool.query(
      `SELECT * FROM persona_versions WHERE persona_id = $1 AND version = $2`,
      [profile.id, input.diffFrom],
    )
    if (!fromRes.rows[0]) {
      throw new HttpError(
        404,
        'PERSONA_VERSION_NOT_FOUND',
        `Diff base version v${input.diffFrom} not found for ${profile.slug}`,
      )
    }
    const fromVer = mapVersionRow(fromRes.rows[0])
    const computed = computeUnifiedLineDiff(
      fromVer.bodyMd,
      version.bodyMd,
      `${profile.slug}@v${fromVer.version}`,
      `${profile.slug}@v${version.version}`,
    )
    diff = {
      personaId: profile.id,
      fromVersion: fromVer.version,
      toVersion: version.version,
      fromSha256: fromVer.sha256,
      toSha256: version.sha256,
      unifiedDiff: computed.unifiedDiff,
      changed: computed.changed,
    }
  }

  return {
    persona: profile,
    version,
    ...(versions ? { versions } : {}),
    ...(diff !== undefined ? { diff } : {}),
  }
}

export interface UpsertPersonaLocalInput {
  subject: string
  projectId: string
  actorId: string
  input: BridgePersonaUpsertRequest
  eventsBus?: EventEmitter
}

export async function upsertPersonaLocal(
  pool: Pool,
  args: UpsertPersonaLocalInput,
): Promise<{
  mode: BridgePersonaUpsertRequest['mode']
  persona: PersonaProfile
  version: PersonaVersion | null
  proposal: PersonaProposal | null
  signalId: string | null
  scrubApplied: boolean
}> {
  await ensurePersonasSchema(pool)
  await ensureSignalBusSchema(pool)
  const { subject, projectId, actorId, input, eventsBus } = args
  assertCleanMetadata(input.slug, input.tags)

  let liveSignalToEmit: Awaited<ReturnType<typeof insertPlatformSignalTx>>['signal'] | null = null

  const result = await withTransaction(pool, async (client) => {
    if (input.mode === 'create') {
      const scope = input.scope ?? 'project'
      if (scope === 'platform') {
        throw new HttpError(
          403,
          'PLATFORM_PERSONA_OPERATOR_ONLY',
          'Platform personas are operator-managed; create an account/project persona or use mode="propose".',
        )
      }
      const cleanName = sanitizePersonaShortText(input.displayName!, 120)
      const cleanSummary = sanitizePersonaShortText(input.summary ?? '', 400)
      const cleanBody = sanitizePersonaMarkdown(input.bodyMd!)
      if (!cleanName.text || !cleanBody.text) {
        throw new HttpError(400, 'INVALID_REQUEST', 'displayName and bodyMd cannot be empty after sanitization')
      }
      const cleanChange = sanitizePersonaShortText(input.changeSummary ?? 'Initial version', 400)
      const cleanProv = sanitizeProvenance(input.provenance)
      const scrubApplied =
        cleanName.scrubApplied ||
        cleanSummary.scrubApplied ||
        cleanBody.scrubApplied ||
        cleanChange.scrubApplied ||
        cleanProv.scrubApplied

      let parentPersonaId: string | null = null
      let parentVersion: number | null = null
      if (input.parentPersonaId) {
        const parent = await resolveReadableProfile(client, subject, projectId, input.parentPersonaId)
        if (!parent) {
          throw new HttpError(404, 'PERSONA_NOT_FOUND', `Parent persona not found: ${input.parentPersonaId}`)
        }
        parentPersonaId = parent.id
        parentVersion = input.parentVersion ?? parent.activeVersion
        const pvCheck = await client.query(
          `SELECT 1 FROM persona_versions WHERE persona_id = $1 AND version = $2`,
          [parentPersonaId, parentVersion],
        )
        if (!pvCheck.rows[0]) {
          throw new HttpError(404, 'PERSONA_VERSION_NOT_FOUND', `Parent persona version v${parentVersion} not found`)
        }
      }

      const id = newPersonaPrefixedId('per')
      const verId = newPersonaPrefixedId('prv')
      try {
        const pRes = await client.query(
          `INSERT INTO persona_profiles (
             id, slug, scope, subject, project_id, vertical, display_name, summary, tags,
             parent_persona_id, parent_version, active_version, latest_version, status, created_by,
             created_at, updated_at
           ) VALUES (
             $1, $2, $3, $4, $5, $6, $7, $8, $9::text[], $10, $11, 1, 1, 'active', $12,
             date_trunc('milliseconds', NOW()), date_trunc('milliseconds', NOW())
           ) RETURNING *`,
          [
            id, input.slug!, scope, subject, scope === 'project' ? projectId : null,
            input.vertical ?? 'general', cleanName.text, cleanSummary.text, input.tags ?? [],
            parentPersonaId, parentVersion, actorId,
          ],
        )
        const vRes = await client.query(
          `INSERT INTO persona_versions (
             id, persona_id, version, body_md, sha256, change_summary,
             provenance_json, scrub_applied, created_by, created_at
           ) VALUES ($1, $2, 1, $3, $4, $5, $6::jsonb, $7, $8, date_trunc('milliseconds', NOW()))
           RETURNING *`,
          [
            verId, id, cleanBody.text, cleanBody.sha256, cleanChange.text,
            JSON.stringify(cleanProv.provenance), scrubApplied, actorId,
          ],
        )
        return {
          mode: 'create' as const,
          persona: mapProfileRow(pRes.rows[0]!),
          version: mapVersionRow(vRes.rows[0]!),
          proposal: null,
          signalId: null,
          scrubApplied,
        }
      } catch (err) {
        if ((err as { code?: string })?.code === '23505') {
          throw new HttpError(409, 'PERSONA_SLUG_CONFLICT', `Persona slug "${input.slug}" already exists in scope "${scope}"`)
        }
        throw err
      }
    }

    const targetRef = (input.personaId ?? input.idOrSlug)!
    const profile = await resolveReadableProfile(client, subject, projectId, targetRef, true)
    if (!profile) throw new HttpError(404, 'PERSONA_NOT_FOUND', `Persona not found: ${targetRef}`)

    if (input.mode === 'propose') {
      const baseVersion = input.baseVersion ?? profile.activeVersion
      const baseCheck = await client.query(
        `SELECT 1 FROM persona_versions WHERE persona_id = $1 AND version = $2`,
        [profile.id, baseVersion],
      )
      if (!baseCheck.rows[0]) {
        throw new HttpError(404, 'PERSONA_VERSION_NOT_FOUND', `Base version v${baseVersion} not found for ${profile.slug}`)
      }
      const cleanBody = sanitizePersonaMarkdown(input.bodyMd!)
      const cleanChange = sanitizePersonaShortText(input.changeSummary!, 400)
      if (!cleanBody.text || !cleanChange.text) {
        throw new HttpError(400, 'INVALID_REQUEST', 'bodyMd and changeSummary cannot be empty after sanitization')
      }
      const cleanProv = sanitizeProvenance(input.provenance)
      if (cleanProv.provenance.sourceThreadId) {
        await assertOwnedThread(client, subject, projectId, cleanProv.provenance.sourceThreadId)
      }
      const scrubApplied = cleanBody.scrubApplied || cleanChange.scrubApplied || cleanProv.scrubApplied
      const proposalId = newPersonaPrefixedId('prp')
      const propRes = await client.query(
        `INSERT INTO persona_proposals (
           id, persona_id, base_version, proposed_body_md, sha256, change_summary,
           provenance_json, status, submitted_by_role, submitted_by_id, submitted_subject,
           scrub_applied, created_at
         ) VALUES (
           $1, $2, $3, $4, $5, $6, $7::jsonb, 'pending', 'agent', $8, $9, $10,
           date_trunc('milliseconds', NOW())
         ) RETURNING *`,
        [
          proposalId, profile.id, baseVersion, cleanBody.text, cleanBody.sha256, cleanChange.text,
          JSON.stringify(cleanProv.provenance), actorId, subject, scrubApplied,
        ],
      )

      const safeProvenanceMeta: Record<string, string> = {}
      if (cleanProv.provenance.sourceThreadId) safeProvenanceMeta.sourceThreadId = cleanProv.provenance.sourceThreadId
      if (cleanProv.provenance.sourceSignalId) safeProvenanceMeta.sourceSignalId = cleanProv.provenance.sourceSignalId
      if (cleanProv.provenance.sourceMessageId) safeProvenanceMeta.sourceMessageId = cleanProv.provenance.sourceMessageId

      // Emit metadata-only Comms Bus signal — NEVER include raw body_md!
      const sigRes = await insertPlatformSignalTx(client, {
        topic: 'persona.insight_proposed',
        severity: 'low',
        source: 'agent_mcp',
        projectId,
        threadId: cleanProv.provenance.sourceThreadId ?? null,
        subject,
        actorRole: 'agent',
        actorId,
        title: `Persona insight proposed: ${profile.slug} (base v${baseVersion})`,
        summary: cleanChange.text,
        payload: {
          personaId: profile.id,
          slug: profile.slug,
          scope: profile.scope,
          vertical: profile.vertical,
          proposalId,
          baseVersion,
          sha256: cleanBody.sha256,
          changeSummary: cleanChange.text,
          provenance: safeProvenanceMeta,
        },
        preScrubbed: scrubApplied,
      })
      if (!sigRes.deduplicated) liveSignalToEmit = sigRes.signal

      return {
        mode: 'propose' as const,
        persona: profile,
        version: null,
        proposal: mapProposalRow(propRes.rows[0]!),
        signalId: sigRes.signal.id,
        scrubApplied,
      }
    }

    if (profile.scope === 'platform') {
      throw new HttpError(
        403,
        'PLATFORM_PERSONA_OPERATOR_ONLY',
        'Platform personas cannot be modified directly. Use mode="propose" or fork to account/project scope.',
      )
    }

    if (input.mode === 'new_version') {
      if (input.expectedLatestVersion !== undefined && profile.latestVersion !== input.expectedLatestVersion) {
        throw new HttpError(
          409,
          'VERSION_CONFLICT',
          `Expected latest version v${input.expectedLatestVersion}, actual v${profile.latestVersion}`,
        )
      }
      const cleanBody = sanitizePersonaMarkdown(input.bodyMd!)
      if (!cleanBody.text) {
        throw new HttpError(400, 'INVALID_REQUEST', 'bodyMd cannot be empty after sanitization')
      }
      const cleanChange = sanitizePersonaShortText(input.changeSummary ?? '', 400)
      const cleanName = input.displayName ? sanitizePersonaShortText(input.displayName, 120) : null
      const cleanSummary = input.summary !== undefined ? sanitizePersonaShortText(input.summary, 400) : null
      const cleanProv = sanitizeProvenance(input.provenance)
      const scrubApplied =
        cleanBody.scrubApplied || cleanChange.scrubApplied ||
        Boolean(cleanName?.scrubApplied) || Boolean(cleanSummary?.scrubApplied) || cleanProv.scrubApplied

      const nextVer = profile.latestVersion + 1
      const nextActive = input.activate !== false ? nextVer : profile.activeVersion
      const vRes = await client.query(
        `INSERT INTO persona_versions (
           id, persona_id, version, body_md, sha256, change_summary,
           provenance_json, scrub_applied, created_by, created_at
         ) VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8, $9, date_trunc('milliseconds', NOW()))
         RETURNING *`,
        [
          newPersonaPrefixedId('prv'), profile.id, nextVer, cleanBody.text, cleanBody.sha256,
          cleanChange.text, JSON.stringify(cleanProv.provenance), scrubApplied, actorId,
        ],
      )
      const pRes = await client.query(
        `UPDATE persona_profiles
         SET latest_version = $2, active_version = $3,
             display_name = COALESCE($4, display_name), summary = COALESCE($5, summary),
             tags = COALESCE($6::text[], tags), updated_at = date_trunc('milliseconds', NOW())
         WHERE id = $1 RETURNING *`,
        [
          profile.id, nextVer, nextActive,
          cleanName?.text || null, cleanSummary ? cleanSummary.text : null, input.tags ?? null,
        ],
      )
      return {
        mode: 'new_version' as const,
        persona: mapProfileRow(pRes.rows[0]!),
        version: mapVersionRow(vRes.rows[0]!),
        proposal: null,
        signalId: null,
        scrubApplied,
      }
    }

    // mode === 'promote' | 'rollback'
    const targetVersion = input.targetVersion!
    const verRes = await client.query(
      `SELECT * FROM persona_versions WHERE persona_id = $1 AND version = $2`,
      [profile.id, targetVersion],
    )
    if (!verRes.rows[0]) {
      throw new HttpError(404, 'PERSONA_VERSION_NOT_FOUND', `Persona ${profile.slug} version v${targetVersion} not found`)
    }
    const targetVer = mapVersionRow(verRes.rows[0])
    const prevActive = profile.activeVersion
    const cleanChange = sanitizePersonaShortText(
      input.changeSummary || `${input.mode} active version v${prevActive} -> v${targetVersion}`,
      400,
    )
    const pRes = await client.query(
      `UPDATE persona_profiles SET active_version = $2, updated_at = date_trunc('milliseconds', NOW())
       WHERE id = $1 RETURNING *`,
      [profile.id, targetVersion],
    )
    const sigRes = await insertPlatformSignalTx(client, {
      topic: 'persona.version_promoted',
      severity: 'info',
      source: 'system',
      projectId,
      subject,
      actorRole: 'agent',
      actorId,
      title: `Persona version ${input.mode}: ${profile.slug} (v${prevActive} -> v${targetVersion})`,
      summary: cleanChange.text || `Updated ${profile.slug} active version to v${targetVersion}`,
      payload: {
        personaId: profile.id,
        slug: profile.slug,
        scope: profile.scope,
        vertical: profile.vertical,
        version: targetVersion,
        previousActiveVersion: prevActive,
        sha256: targetVer.sha256,
        proposalId: null,
        changeSummary: cleanChange.text,
      },
      preScrubbed: cleanChange.scrubApplied,
    })
    if (!sigRes.deduplicated) liveSignalToEmit = sigRes.signal

    return {
      mode: input.mode,
      persona: mapProfileRow(pRes.rows[0]!),
      version: targetVer,
      proposal: null,
      signalId: sigRes.signal.id,
      scrubApplied: cleanChange.scrubApplied,
    }
  })

  if (liveSignalToEmit) emitPlatformSignalLive(pool, liveSignalToEmit, eventsBus)
  return result
}

export interface ListBindingsLocalInput {
  subject: string
  projectId: string
  targetType?: PersonaTargetType
  targetId?: string
  relation?: PersonaRelation
  includeBody?: boolean
}

export async function listBindingsLocal(
  pool: Pool,
  input: ListBindingsLocalInput,
): Promise<ResolvedPersonaBinding[]> {
  await ensurePersonasSchema(pool)
  await ensureSignalBusSchema(pool)
  const params: unknown[] = [input.subject, input.projectId]
  const push = (val: unknown): string => {
    params.push(val)
    return `$${params.length}`
  }

  const conditions: string[] = [
    'b.subject = $1',
    `(b.target_type <> 'project' OR b.target_id = $2)`,
    `(b.target_type <> 'thread' OR (pt.id IS NOT NULL AND pt.subject = $1 AND (pt.project_id IS NULL OR pt.project_id = $2)))`,
  ]
  if (input.targetType) {
    const safeTargetId =
      input.targetType === 'project' || input.targetType === 'account'
        ? enforceTargetScope(input.targetType, input.targetId, input.subject, input.projectId)
        : input.targetId?.trim() || undefined
    if (safeTargetId) {
      if (containsSecretMaterial(safeTargetId)) {
        throw new HttpError(400, 'INVALID_REQUEST', 'targetId must not contain secret material')
      }
      if (input.targetType === 'thread') {
        await assertOwnedThread(pool, input.subject, input.projectId, safeTargetId, pool)
      } else if (input.targetType === 'contact') {
        await assertOwnedContact(pool, input.subject, safeTargetId, pool)
      }
    }
    conditions.push(`b.target_type = ${push(input.targetType)}`)
    if (safeTargetId) {
      conditions.push(`b.target_id = ${push(safeTargetId)}`)
    }
  } else if (input.targetId?.trim()) {
    const tid = input.targetId.trim()
    if (containsSecretMaterial(tid)) {
      throw new HttpError(400, 'INVALID_REQUEST', 'targetId must not contain secret material')
    }
    conditions.push(`b.target_id = ${push(tid)}`)
  }
  if (input.relation) conditions.push(`b.relation = ${push(input.relation)}`)

  const { rows } = await pool.query(
    `SELECT
       b.id AS b_id, b.subject AS b_subject, b.target_type AS b_target_type, b.target_id AS b_target_id,
       b.relation AS b_relation, b.persona_id AS b_persona_id, b.pinned_version AS b_pinned_version,
       b.note AS b_note, b.created_by AS b_created_by, b.created_at AS b_created_at, b.updated_at AS b_updated_at,
       p.id AS p_id, p.slug AS p_slug, p.scope AS p_scope, p.subject AS p_subject, p.project_id AS p_project_id,
       p.vertical AS p_vertical, p.display_name AS p_display_name, p.summary AS p_summary, p.tags AS p_tags,
       p.parent_persona_id AS p_parent_persona_id, p.parent_version AS p_parent_version,
       p.active_version AS p_active_version, p.latest_version AS p_latest_version, p.status AS p_status,
       p.created_by AS p_created_by, p.created_at AS p_created_at, p.updated_at AS p_updated_at,
       v.version AS v_version, v.sha256 AS v_sha256, v.body_md AS v_body_md
     FROM persona_bindings b
     INNER JOIN persona_profiles p ON p.id = b.persona_id
     INNER JOIN persona_versions v
       ON v.persona_id = p.id AND v.version = COALESCE(b.pinned_version, p.active_version)
     LEFT JOIN platform_threads pt
       ON b.target_type = 'thread' AND pt.id = b.target_id
     WHERE ${conditions.join(' AND ')}
     ORDER BY b.updated_at DESC, p.slug ASC`,
    params,
  )

  return rows.map((r) => {
    const binding = mapBindingRow({
      id: r.b_id, subject: r.b_subject, target_type: r.b_target_type, target_id: r.b_target_id,
      relation: r.b_relation, persona_id: r.b_persona_id, pinned_version: r.b_pinned_version,
      note: r.b_note, created_by: r.b_created_by, created_at: r.b_created_at, updated_at: r.b_updated_at,
    })
    const persona = mapProfileRow({
      id: r.p_id, slug: r.p_slug, scope: r.p_scope, subject: r.p_subject, project_id: r.p_project_id,
      vertical: r.p_vertical, display_name: r.p_display_name, summary: r.p_summary, tags: r.p_tags,
      parent_persona_id: r.p_parent_persona_id, parent_version: r.p_parent_version,
      active_version: r.p_active_version, latest_version: r.p_latest_version, status: r.p_status,
      created_by: r.p_created_by, created_at: r.p_created_at, updated_at: r.p_updated_at,
    })
    const effectiveVersion = Number(r.v_version)
    const hasNewerVersion =
      binding.pinnedVersion !== null &&
      (persona.activeVersion > binding.pinnedVersion || persona.latestVersion > binding.pinnedVersion)
    return {
      ...binding,
      persona,
      effectiveVersion,
      activeVersion: persona.activeVersion,
      latestVersion: persona.latestVersion,
      hasNewerVersion,
      effectiveSha256: String(r.v_sha256),
      ...(input.includeBody ? { bodyMd: String(r.v_body_md) } : {}),
    }
  })
}

export interface BindPersonaLocalInput {
  subject: string
  projectId: string
  actorId: string
  input: BridgePersonaBindRequest
}

export async function bindPersonaLocal(
  pool: Pool,
  args: BindPersonaLocalInput,
): Promise<{
  action: 'bind' | 'unbind'
  targetType: PersonaTargetType
  targetId: string
  binding: PersonaBinding | null
  removed: boolean
  resolved: ResolvedPersonaBinding | null
}> {
  await ensurePersonasSchema(pool)
  const { subject, projectId, actorId, input } = args
  const action = input.action ?? 'bind'
  const targetType = input.targetType ?? 'project'

  if (action === 'unbind') {
    if (input.bindingId) {
      const existing = await pool.query(
        `SELECT * FROM persona_bindings WHERE id = $1 AND subject = $2`,
        [input.bindingId, subject],
      )
      if (!existing.rows[0]) {
        throw new HttpError(404, 'BINDING_NOT_FOUND', `Binding not found: ${input.bindingId}`)
      }
      const row = mapBindingRow(existing.rows[0])
      enforceTargetScope(row.targetType, row.targetId, subject, projectId)
      if (row.targetType === 'thread') {
        await assertOwnedThread(pool, subject, projectId, row.targetId, pool)
      } else if (row.targetType === 'contact') {
        await assertOwnedContact(pool, subject, row.targetId, pool)
      }
      await pool.query(`DELETE FROM persona_bindings WHERE id = $1 AND subject = $2`, [row.id, subject])
      return { action: 'unbind', targetType: row.targetType, targetId: row.targetId, binding: row, removed: true, resolved: null }
    }

    const targetId = enforceTargetScope(targetType, input.targetId, subject, projectId)
    if (targetType === 'thread') {
      await assertOwnedThread(pool, subject, projectId, targetId, pool)
    } else if (targetType === 'contact') {
      await assertOwnedContact(pool, subject, targetId, pool)
    }
    const relation = input.relation ?? 'primary_reviewer'
    const profile = await resolveReadableProfile(pool, subject, projectId, input.personaId!)
    if (!profile) throw new HttpError(404, 'PERSONA_NOT_FOUND', `Persona not found: ${input.personaId}`)
    const delRes = await pool.query(
      `DELETE FROM persona_bindings
       WHERE subject = $1 AND target_type = $2 AND target_id = $3 AND relation = $4 AND persona_id = $5
       RETURNING *`,
      [subject, targetType, targetId, relation, profile.id],
    )
    const deleted = delRes.rows[0] ? mapBindingRow(delRes.rows[0]) : null
    return { action: 'unbind', targetType, targetId, binding: deleted, removed: Boolean(deleted), resolved: null }
  }

  const targetId = enforceTargetScope(targetType, input.targetId, subject, projectId)
  if (targetType === 'thread') {
    await assertOwnedThread(pool, subject, projectId, targetId, pool)
  } else if (targetType === 'contact') {
    await assertOwnedContact(pool, subject, targetId, pool)
  }
  const relation = input.relation ?? 'primary_reviewer'
  const profile = await resolveReadableProfile(pool, subject, projectId, input.personaId!)
  if (!profile) throw new HttpError(404, 'PERSONA_NOT_FOUND', `Persona not found: ${input.personaId}`)
  if (profile.status !== 'active') {
    throw new HttpError(409, 'PERSONA_ARCHIVED', `Cannot bind archived persona: ${profile.id}`)
  }

  const effectivePin =
    input.pinnedVersion !== undefined
      ? input.pinnedVersion
      : targetType === 'project'
        ? profile.activeVersion
        : null
  const verNum = effectivePin ?? profile.activeVersion
  const verRes = await pool.query(
    `SELECT version, sha256 FROM persona_versions WHERE persona_id = $1 AND version = $2`,
    [profile.id, verNum],
  )
  if (!verRes.rows[0]) {
    throw new HttpError(404, 'PERSONA_VERSION_NOT_FOUND', `Persona ${profile.slug} version v${verNum} not found`)
  }

  const cleanNote = input.note ? sanitizePersonaShortText(input.note, 300).text || null : null
  const { rows } = await pool.query(
    `INSERT INTO persona_bindings (
       id, subject, target_type, target_id, relation, persona_id,
       pinned_version, note, created_by, created_at, updated_at
     ) VALUES (
       $1, $2, $3, $4, $5, $6, $7, $8, $9,
       date_trunc('milliseconds', NOW()), date_trunc('milliseconds', NOW())
     )
     ON CONFLICT (subject, target_type, target_id, relation, persona_id) DO UPDATE SET
       pinned_version = EXCLUDED.pinned_version,
       note = COALESCE(EXCLUDED.note, persona_bindings.note),
       updated_at = date_trunc('milliseconds', NOW())
     RETURNING *`,
    [newPersonaPrefixedId('prb'), subject, targetType, targetId, relation, profile.id, effectivePin, cleanNote, actorId],
  )
  const binding = mapBindingRow(rows[0]!)
  const effectiveVersion = Number(verRes.rows[0].version)
  const hasNewerVersion =
    binding.pinnedVersion !== null &&
    (profile.activeVersion > binding.pinnedVersion || profile.latestVersion > binding.pinnedVersion)

  return {
    action: 'bind',
    targetType,
    targetId,
    binding,
    removed: false,
    resolved: {
      ...binding,
      persona: profile,
      effectiveVersion,
      activeVersion: profile.activeVersion,
      latestVersion: profile.latestVersion,
      hasNewerVersion,
      effectiveSha256: String(verRes.rows[0].sha256),
    },
  }
}
