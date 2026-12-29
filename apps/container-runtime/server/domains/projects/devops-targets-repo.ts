// Encrypted Per-Project DevOps Target Bindings Repository (Track 1: 「小工坊」 Phase 2)
// - Persists `git_repo`, `ssh_host`, and `agentdeploy_app` targets in `project_devops_targets`.
// - Reuses `ExternalCredentialVault` (AES-256-GCM + HKDF-SHA256) with tenant+project+target+kind AAD.
// - Customer DTOs NEVER include `encrypted_secret_json` or plaintext credentials; Bridge `resolve`
//   decrypts only after strict project/owner/AAD verification and NEVER logs secrets.
import { createHash, randomUUID } from 'node:crypto'
import type { Pool } from 'pg'
import {
  AgentDeployAppTargetConfigSchema,
  AgentDeploySecretInputSchema,
  DevopsTargetIdSchema,
  GitRepoSecretInputSchema,
  GitRepoTargetConfigSchema,
  SshHostSecretInputSchema,
  SshHostTargetConfigSchema,
  UpsertDevopsTargetRequestSchema,
  type DevopsTargetKind,
  type DevopsTargetRecord,
  type DevopsTargetSecretInput,
  type ResolvedDevopsTargetResponse,
} from '@agentrouter-top/container-protocol'
import { withTransaction } from '../../db.ts'
import { HttpError } from '../../errors.ts'
import type {
  CredentialVaultAadContext,
  DevopsTargetVaultKind,
  ExternalCredentialVault,
} from '../external-ingest/credential-vault.ts'

export const MAX_DEVOPS_TARGETS_PER_PROJECT = 50

interface ProjectDevopsTargetRow {
  id: string
  project_id: string
  owner_subject: string
  kind: DevopsTargetKind
  label: string
  config_json: unknown
  encrypted_secret_json: string | null
  secret_hint: string | null
  secret_updated_at: string | Date | null
  created_at: string | Date
  updated_at: string | Date
}

function toIsoString(value: string | Date): string {
  return value instanceof Date ? value.toISOString() : new Date(value).toISOString()
}

function toNullableIsoString(value: string | Date | null | undefined): string | null {
  return value ? toIsoString(value) : null
}

function toVaultKind(kind: DevopsTargetKind): DevopsTargetVaultKind {
  return `devops_${kind}`
}

export function buildDevopsTargetAad(input: {
  projectId: string
  targetId: string
  ownerSubject: string
  kind: DevopsTargetKind
}): CredentialVaultAadContext {
  // Bijective encoding ensures neither projectId nor targetId can collide across boundaries.
  return {
    endpointId: `devops:${encodeURIComponent(input.projectId)}:${encodeURIComponent(input.targetId)}`,
    ownerSubject: input.ownerSubject,
    kind: toVaultKind(input.kind),
  }
}

function sha256Short(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex').slice(0, 8)
}

function maskTokenTail(label: string, token: string): string {
  const trimmed = token.trim()
  return trimmed.length >= 10 ? `${label}:***${trimmed.slice(-4)}` : `${label} (configured)`
}

/**
 * Generates a safe, display-only hint for UI feedback without revealing passwords,
 * short tokens, key bytes, or token prefixes.
 */
export function computeDevopsSecretHint(
  kind: DevopsTargetKind,
  secret: DevopsTargetSecretInput,
): string {
  if (kind === 'git_repo') {
    const s = secret as { token?: string; sshPrivateKey?: string }
    if (s.sshPrivateKey) return `ssh-key (sha256:${sha256Short(s.sshPrivateKey.trim())})`
    if (s.token) return maskTokenTail('pat', s.token)
    return 'git-auth (configured)'
  }
  if (kind === 'ssh_host') {
    const s = secret as { privateKey?: string; password?: string }
    if (s.privateKey) return `ssh-key (sha256:${sha256Short(s.privateKey.trim())})`
    if (s.password) return 'password (configured)'
    return 'ssh-auth (configured)'
  }
  const s = secret as { apiKey?: string; registryPassword?: string }
  if (s.apiKey) return maskTokenTail('api-key', s.apiKey)
  if (s.registryPassword) return 'registry (configured)'
  return 'deploy-auth (configured)'
}

function mapRowToSanitizedRecord(row: ProjectDevopsTargetRow): DevopsTargetRecord {
  const rawConfig = typeof row.config_json === 'string' ? (JSON.parse(row.config_json) as unknown) : (row.config_json ?? {})
  const base = {
    id: row.id,
    projectId: row.project_id,
    label: row.label,
    hasSecret: Boolean(row.encrypted_secret_json && row.encrypted_secret_json.trim().length > 0),
    secretHint: row.secret_hint ?? null,
    secretUpdatedAt: toNullableIsoString(row.secret_updated_at),
    createdAt: toIsoString(row.created_at),
    updatedAt: toIsoString(row.updated_at),
  }
  if (row.kind === 'git_repo') {
    return { ...base, kind: 'git_repo', config: GitRepoTargetConfigSchema.parse(rawConfig) }
  }
  if (row.kind === 'ssh_host') {
    return { ...base, kind: 'ssh_host', config: SshHostTargetConfigSchema.parse(rawConfig) }
  }
  return { ...base, kind: 'agentdeploy_app', config: AgentDeployAppTargetConfigSchema.parse(rawConfig) }
}

export async function listProjectDevopsTargets(
  pool: Pool,
  projectId: string,
  options: { kind?: DevopsTargetKind } = {},
): Promise<DevopsTargetRecord[]> {
  const res = options.kind
    ? await pool.query<ProjectDevopsTargetRow>(
        `SELECT id, project_id, owner_subject, kind, label, config_json,
                encrypted_secret_json, secret_hint, secret_updated_at, created_at, updated_at
           FROM project_devops_targets
          WHERE project_id = $1 AND kind = $2
          ORDER BY updated_at DESC, id ASC`,
        [projectId, options.kind],
      )
    : await pool.query<ProjectDevopsTargetRow>(
        `SELECT id, project_id, owner_subject, kind, label, config_json,
                encrypted_secret_json, secret_hint, secret_updated_at, created_at, updated_at
           FROM project_devops_targets
          WHERE project_id = $1
          ORDER BY updated_at DESC, id ASC`,
        [projectId],
      )
  return res.rows.map(mapRowToSanitizedRecord)
}

export async function upsertProjectDevopsTarget(
  deps: { pool: Pool; vault: ExternalCredentialVault },
  input: {
    projectId: string
    ownerSubject: string
    targetIdFromPath?: string
    rawBody: unknown
  },
): Promise<{ target: DevopsTargetRecord; created: boolean }> {
  const parsed = UpsertDevopsTargetRequestSchema.parse(input.rawBody)
  let targetId: string
  if (input.targetIdFromPath !== undefined) {
    const validatedPathId = DevopsTargetIdSchema.parse(input.targetIdFromPath)
    if (parsed.id && parsed.id !== validatedPathId) {
      throw new HttpError(
        400,
        'devops_target_id_mismatch',
        `Body target id "${parsed.id}" does not match path targetId "${validatedPathId}"`,
      )
    }
    targetId = validatedPathId
  } else {
    targetId = parsed.id ?? `dt_${randomUUID().replace(/-/g, '').slice(0, 24)}`
  }

  return withTransaction(deps.pool, async (client) => {
    const existingRes = await client.query<ProjectDevopsTargetRow>(
      `SELECT id, project_id, owner_subject, kind, label, config_json,
              encrypted_secret_json, secret_hint, secret_updated_at, created_at, updated_at
         FROM project_devops_targets
        WHERE id = $1
        FOR UPDATE`,
      [targetId],
    )
    const existing = existingRes.rows[0] ?? null

    if (existing && existing.project_id !== input.projectId) {
      if (input.targetIdFromPath !== undefined) {
        throw new HttpError(404, 'devops_target_not_found', `DevOps target not found: ${targetId}`)
      }
      throw new HttpError(409, 'devops_target_id_conflict', `DevOps target ID "${targetId}" is already in use`)
    }
    if (existing && existing.kind !== parsed.kind) {
      throw new HttpError(
        409,
        'devops_target_kind_immutable',
        `Cannot change DevOps target kind from "${existing.kind}" to "${parsed.kind}"`,
      )
    }
    if (!existing) {
      const countRes = await client.query<{ cnt: string }>(
        `SELECT COUNT(*)::text AS cnt FROM project_devops_targets WHERE project_id = $1`,
        [input.projectId],
      )
      if (Number(countRes.rows[0]?.cnt ?? '0') >= MAX_DEVOPS_TARGETS_PER_PROJECT) {
        throw new HttpError(
          400,
          'devops_targets_limit_reached',
          `Project may have at most ${MAX_DEVOPS_TARGETS_PER_PROJECT} DevOps targets`,
        )
      }
    }

    let encryptedSecretJson: string | null
    let secretHint: string | null
    let secretUpdatedAt: string | null

    if (parsed.clearSecret === true || parsed.secret === null) {
      encryptedSecretJson = null
      secretHint = null
      secretUpdatedAt = null
    } else if (parsed.secret !== undefined) {
      const aad = buildDevopsTargetAad({
        projectId: input.projectId,
        targetId,
        ownerSubject: input.ownerSubject,
        kind: parsed.kind,
      })
      encryptedSecretJson = deps.vault.encryptEndpointCredentials(
        parsed.secret as Record<string, unknown>,
        aad,
      )
      secretHint = computeDevopsSecretHint(parsed.kind, parsed.secret)
      secretUpdatedAt = new Date().toISOString()
    } else if (existing) {
      encryptedSecretJson = existing.encrypted_secret_json
      secretHint = existing.secret_hint
      secretUpdatedAt = toNullableIsoString(existing.secret_updated_at)
    } else {
      encryptedSecretJson = null
      secretHint = null
      secretUpdatedAt = null
    }

    if (existing) {
      const updated = await client.query<ProjectDevopsTargetRow>(
        `UPDATE project_devops_targets
            SET label = $3,
                config_json = $4::jsonb,
                encrypted_secret_json = $5,
                secret_hint = $6,
                secret_updated_at = $7,
                updated_at = NOW()
          WHERE id = $1 AND project_id = $2
      RETURNING id, project_id, owner_subject, kind, label, config_json,
                encrypted_secret_json, secret_hint, secret_updated_at, created_at, updated_at`,
        [
          targetId,
          input.projectId,
          parsed.label,
          JSON.stringify(parsed.config),
          encryptedSecretJson,
          secretHint,
          secretUpdatedAt,
        ],
      )
      return { target: mapRowToSanitizedRecord(updated.rows[0]!), created: false }
    }

    const inserted = await client.query<ProjectDevopsTargetRow>(
      `INSERT INTO project_devops_targets (
         id, project_id, owner_subject, kind, label, config_json,
         encrypted_secret_json, secret_hint, secret_updated_at
       ) VALUES ($1, $2, $3, $4, $5, $6::jsonb, $7, $8, $9)
       RETURNING id, project_id, owner_subject, kind, label, config_json,
                 encrypted_secret_json, secret_hint, secret_updated_at, created_at, updated_at`,
      [
        targetId,
        input.projectId,
        input.ownerSubject,
        parsed.kind,
        parsed.label,
        JSON.stringify(parsed.config),
        encryptedSecretJson,
        secretHint,
        secretUpdatedAt,
      ],
    )
    return { target: mapRowToSanitizedRecord(inserted.rows[0]!), created: true }
  })
}

export async function deleteProjectDevopsTarget(
  pool: Pool,
  projectId: string,
  targetId: string,
): Promise<{ ok: true; deleted: true; targetId: string }> {
  const validatedId = DevopsTargetIdSchema.parse(targetId)
  const res = await pool.query<{ id: string }>(
    `DELETE FROM project_devops_targets WHERE id = $1 AND project_id = $2 RETURNING id`,
    [validatedId, projectId],
  )
  if (!res.rows[0]) {
    throw new HttpError(404, 'devops_target_not_found', `DevOps target not found: ${validatedId}`)
  }
  return { ok: true, deleted: true, targetId: validatedId }
}

export async function resolveProjectDevopsTargetForBridge(
  deps: { pool: Pool; vault: ExternalCredentialVault },
  input: { projectId: string; ownerSubject: string; targetId: string },
): Promise<ResolvedDevopsTargetResponse> {
  const validatedId = DevopsTargetIdSchema.parse(input.targetId)
  const res = await deps.pool.query<ProjectDevopsTargetRow>(
    `SELECT id, project_id, owner_subject, kind, label, config_json,
            encrypted_secret_json, secret_hint, secret_updated_at, created_at, updated_at
       FROM project_devops_targets
      WHERE id = $1 AND project_id = $2`,
    [validatedId, input.projectId],
  )
  const row = res.rows[0]
  if (!row) {
    throw new HttpError(404, 'devops_target_not_found', `DevOps target not found: ${validatedId}`)
  }
  if (row.owner_subject !== input.ownerSubject) {
    throw new HttpError(403, 'devops_target_owner_mismatch', 'DevOps target owner does not match project owner')
  }

  const target = mapRowToSanitizedRecord(row)
  if (!row.encrypted_secret_json || !row.encrypted_secret_json.trim()) {
    return { target, secret: null } as ResolvedDevopsTargetResponse
  }

  const aad = buildDevopsTargetAad({
    projectId: input.projectId,
    targetId: row.id,
    ownerSubject: input.ownerSubject,
    kind: target.kind,
  })
  const decrypted = deps.vault.decryptEndpointCredentials(row.encrypted_secret_json, aad)
  if (target.kind === 'git_repo') return { target, secret: GitRepoSecretInputSchema.parse(decrypted) }
  if (target.kind === 'ssh_host') return { target, secret: SshHostSecretInputSchema.parse(decrypted) }
  return { target, secret: AgentDeploySecretInputSchema.parse(decrypted) }
}
