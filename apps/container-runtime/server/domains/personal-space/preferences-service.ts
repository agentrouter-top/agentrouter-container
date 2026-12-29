// Personal Long-Term Preferences Doc (`偏好与规范.md`) service.
// Backed on the owner's `shared_customer` entry in `space_files` (path = `偏好与规范.md`),
// strictly UTF-8 size-capped (<= 100 KB) and owner-isolated.
import { randomUUID } from 'node:crypto'
import type { Pool } from 'pg'
import { z } from 'zod'
import type { HandoffUserMemory } from '@agentrouter-top/container-protocol'
import { withTransaction } from '../../db.ts'
import { HttpError } from '../../errors.ts'
import type { SandboxStorage } from '../../storage.ts'
import type { ContainerStore } from '../../store.ts'
import { toIso } from '../shared/mappers.ts'
import type { ProjectAccessContext } from '../shared/types.ts'
import { assertContainedPersonalStorageKey } from './personal-space-service.ts'

export const PREFERENCES_FILENAME = '偏好与规范.md'
export const PREFERENCES_PATH = '偏好与规范.md'
export const MAX_PREFERENCES_BYTES = 100 * 1024 // 100 KB strict cap
export const MAX_USER_MEMORY_PROMPT_BYTES = 4 * 1024 // 4 KB strict Turn Envelope budget
export const USER_MEMORY_READ_ONLY_ERROR_CODE = 'user_memory_read_only_for_agent'

const CANONICAL_USER_MEMORY_LOWER = PREFERENCES_PATH.normalize('NFC').toLowerCase()

export type UserMemoryActorRole = 'customer' | 'agent' | 'bridge' | 'worker' | 'admin'

/**
 * Canonical matcher for the owner's `USER_MEMORY` document (`偏好与规范.md`), resilient to
 * Unicode NFD/NFC normalization, path separators, leading `./` or `/`, and case variants.
 */
export function isUserMemoryPath(rawPathOrFilename: string | null | undefined): boolean {
  if (!rawPathOrFilename) return false
  const normalized = String(rawPathOrFilename)
    .normalize('NFC')
    .replace(/\\/g, '/')
    .replace(/^\.\/+/, '')
    .replace(/^\/+|\/+$/g, '')
    .trim()
  if (!normalized) return false
  const lower = normalized.toLowerCase()
  if (lower === CANONICAL_USER_MEMORY_LOWER) return true
  const base = lower.split('/').pop() ?? ''
  return base === CANONICAL_USER_MEMORY_LOWER
}

export function createUserMemoryReadOnlyError(detail?: string): HttpError {
  return new HttpError(
    403,
    USER_MEMORY_READ_ONLY_ERROR_CODE,
    detail ??
      '个人长期偏好与规范（偏好与规范.md / USER_MEMORY）对 Agent / Bridge / Worker 严格只读，禁止直接写入、覆盖、修改或删除；请提出建议由用户本人确认后在个人偏好设置中保存。',
  )
}

export function assertUserMemoryWriteAllowed(
  actorRole: UserMemoryActorRole | undefined,
  pathOrFilename?: string | null,
): void {
  if (pathOrFilename !== undefined && !isUserMemoryPath(pathOrFilename)) return
  if (actorRole && actorRole !== 'customer') {
    throw createUserMemoryReadOnlyError()
  }
}

export async function isSpaceFileUserMemory(pool: Pool, fileId: string): Promise<boolean> {
  if (!fileId) return false
  const { rows } = await pool.query(
    `SELECT scope, path, filename FROM space_files WHERE id = $1 LIMIT 1`,
    [fileId],
  )
  const row = rows[0]
  if (!row || String(row.scope) !== 'shared_customer') return false
  return isUserMemoryPath(String(row.path ?? '')) || isUserMemoryPath(String(row.filename ?? ''))
}

/**
 * Deterministically truncates a UTF-8 string to at most `maxBytes` without splitting multi-byte
 * codepoints, preserving clean line boundaries when possible.
 */
export function truncateUtf8ToByteLimit(
  rawText: string,
  maxBytes: number = MAX_USER_MEMORY_PROMPT_BYTES,
): { content: string; bytes: number; truncated: boolean } {
  const clean = String(rawText ?? '').replace(/\u0000/g, '').trim()
  const fullBytes = Buffer.byteLength(clean, 'utf8')
  if (fullBytes <= maxBytes) {
    return { content: clean, bytes: fullBytes, truncated: false }
  }
  const suffix = '\n…[truncated]'
  const suffixBytes = Buffer.byteLength(suffix, 'utf8')
  const budget = Math.max(0, maxBytes - suffixBytes)
  let acc = ''
  let usedBytes = 0
  for (const ch of clean) {
    const chBytes = Buffer.byteLength(ch, 'utf8')
    if (usedBytes + chBytes > budget) break
    acc += ch
    usedBytes += chBytes
  }
  const content = `${acc.trimEnd()}${suffix}`
  return { content, bytes: Buffer.byteLength(content, 'utf8'), truncated: true }
}

/**
 * Read-only bounded projection of the owner's `USER_MEMORY` (`偏好与规范.md`, `<= 4 KB`) for
 * Handoff / Turn Envelope injection. Never leaks across tenants and never mutates storage.
 */
export async function getBoundedOwnerPreferencesForPrompt(
  deps: { pool: Pool; storage: SandboxStorage },
  ownerSubject: string,
  maxBytes: number = MAX_USER_MEMORY_PROMPT_BYTES,
): Promise<HandoffUserMemory | null> {
  const { rows } = await deps.pool.query(
    `SELECT * FROM space_files
     WHERE scope = 'shared_customer' AND owner_subject = $1 AND path = $2
     ORDER BY updated_at DESC, created_at DESC
     LIMIT 1`,
    [ownerSubject, PREFERENCES_PATH],
  )
  const row = rows[0]
  if (!row) return null

  const storageRelPath = String(row.storage_rel_path || '')
  assertContainedPersonalStorageKey(deps.storage, storageRelPath, ownerSubject)

  const sha256 = String(row.sha256)
  const rawBytes = await deps.storage.readStoredFile(storageRelPath, sha256)
  const markdown = Buffer.from(rawBytes).toString('utf8').replace(/\u0000/g, '').trim()
  if (!markdown) return null

  const bounded = truncateUtf8ToByteLimit(markdown, maxBytes)
  return {
    fileId: String(row.id),
    path: PREFERENCES_PATH,
    content: bounded.content,
    sha256,
    bytes: bounded.bytes,
    truncated: bounded.truncated,
    updatedAt: toIso(row.updated_at ?? row.created_at),
    readOnly: true,
  }
}

export const UpdatePreferencesBodySchema = z
  .object({
    content: z.string().optional(),
    markdown: z.string().optional(),
  })
  .refine((v) => typeof v.content === 'string' || typeof v.markdown === 'string', {
    message: 'Preferences payload requires "content" or "markdown" string',
  })

export interface PersonalPreferencesDoc {
  ownerSubject: string
  exists: boolean
  hasPreferences: boolean
  fileId: string | null
  path: string
  filename: string
  content: string
  markdown: string
  bytes: number
  sha256: string | null
  updatedAt: string | null
}

export async function hasOwnerPreferences(
  store: ContainerStore,
  ownerSubject: string,
): Promise<boolean> {
  const { rows } = await store.pool.query(
    `SELECT size_bytes FROM space_files
     WHERE scope = 'shared_customer' AND owner_subject = $1 AND path = $2
     ORDER BY updated_at DESC, created_at DESC
     LIMIT 1`,
    [ownerSubject, PREFERENCES_PATH],
  )
  return Boolean(rows[0] && Number(rows[0].size_bytes ?? 0) > 0)
}

export async function getOwnerPreferences(
  store: ContainerStore,
  ownerSubject: string,
): Promise<PersonalPreferencesDoc> {
  const { rows } = await store.pool.query(
    `SELECT * FROM space_files
     WHERE scope = 'shared_customer' AND owner_subject = $1 AND path = $2
     ORDER BY updated_at DESC, created_at DESC
     LIMIT 1`,
    [ownerSubject, PREFERENCES_PATH],
  )
  const row = rows[0]
  if (!row) {
    return {
      ownerSubject,
      exists: false,
      hasPreferences: false,
      fileId: null,
      path: PREFERENCES_PATH,
      filename: PREFERENCES_FILENAME,
      content: '',
      markdown: '',
      bytes: 0,
      sha256: null,
      updatedAt: null,
    }
  }

  const storageRelPath = String(row.storage_rel_path || '')
  assertContainedPersonalStorageKey(store.storage, storageRelPath, ownerSubject)

  const sha256 = String(row.sha256)
  const rawBytes = await store.storage.readStoredFile(storageRelPath, sha256)
  const markdown = Buffer.from(rawBytes).toString('utf8')
  const bytes = Number(row.size_bytes ?? rawBytes.byteLength)

  return {
    ownerSubject,
    exists: true,
    hasPreferences: markdown.trim().length > 0,
    fileId: String(row.id),
    path: PREFERENCES_PATH,
    filename: PREFERENCES_FILENAME,
    content: markdown,
    markdown,
    bytes,
    sha256,
    updatedAt: toIso(row.updated_at ?? row.created_at),
  }
}

export async function putOwnerPreferences(
  store: ContainerStore,
  ownerSubject: string,
  rawBody: unknown,
  options?: { actorRole?: UserMemoryActorRole },
): Promise<PersonalPreferencesDoc> {
  // Hard write-gate: ONLY authenticated user-facing customer endpoints may mutate USER_MEMORY.
  assertUserMemoryWriteAllowed(options?.actorRole ?? 'customer')
  const body = UpdatePreferencesBodySchema.parse(rawBody)
  const text = typeof body.content === 'string' ? body.content : (body.markdown ?? '')
  if (text.includes('\0')) {
    throw new HttpError(400, 'invalid_content', 'Preferences markdown must not contain NUL bytes')
  }

  const data = Buffer.from(text, 'utf8')
  if (data.byteLength > MAX_PREFERENCES_BYTES) {
    throw new HttpError(
      413,
      'payload_too_large',
      `个人偏好与规范文档大小超出上限（最大 ${MAX_PREFERENCES_BYTES / 1024} KB）`,
      { maxBytes: MAX_PREFERENCES_BYTES, actualBytes: data.byteLength },
    )
  }

  const blobFileId = `spf_${randomUUID().slice(0, 12)}`
  const stored = await store.storage.writeSpaceFile({
    scope: 'shared_customer',
    ownerSubject,
    fileId: blobFileId,
    filename: PREFERENCES_FILENAME,
    data,
    contentType: 'text/markdown; charset=utf-8',
  })

  let oldStorageRelPath: string | null = null
  try {
    const saved = await withTransaction(store.pool, async (client) => {
      const existingRes = await client.query(
        `SELECT * FROM space_files
         WHERE scope = 'shared_customer' AND owner_subject = $1 AND path = $2
         ORDER BY updated_at DESC, created_at DESC
         LIMIT 1
         FOR UPDATE`,
        [ownerSubject, PREFERENCES_PATH],
      )
      const existing = existingRes.rows[0] ?? null

      if (existing) {
        oldStorageRelPath = String(existing.storage_rel_path || '')
        const updRes = await client.query(
          `UPDATE space_files
           SET filename = $2,
               mime_type = 'text/markdown; charset=utf-8',
               size_bytes = $3,
               sha256 = $4,
               storage_rel_path = $5,
               uploaded_by = 'customer',
               updated_at = NOW()
           WHERE id = $1
           RETURNING *`,
          [
            String(existing.id),
            PREFERENCES_FILENAME,
            stored.bytes,
            stored.sha256,
            stored.storageRelPath,
          ],
        )
        return updRes.rows[0]!
      }

      const insRes = await client.query(
        `INSERT INTO space_files (
           id, scope, owner_subject, path, filename, mime_type, size_bytes,
           sha256, storage_rel_path, uploaded_by, description, tags, created_at, updated_at
         ) VALUES (
           $1, 'shared_customer', $2, $3, $4, 'text/markdown; charset=utf-8', $5,
           $6, $7, 'customer', $8, $9::jsonb, NOW(), NOW()
         )
         RETURNING *`,
        [
          blobFileId,
          ownerSubject,
          PREFERENCES_PATH,
          PREFERENCES_FILENAME,
          stored.bytes,
          stored.sha256,
          stored.storageRelPath,
          '个人长期偏好与规范（Agent 建仓自动遵循）',
          JSON.stringify(['preferences']),
        ],
      )
      return insRes.rows[0]!
    })

    if (oldStorageRelPath && oldStorageRelPath !== stored.storageRelPath) {
      await store.storage.deleteStoredFile(oldStorageRelPath).catch(() => {})
    }

    return {
      ownerSubject,
      exists: true,
      hasPreferences: text.trim().length > 0,
      fileId: String(saved.id),
      path: PREFERENCES_PATH,
      filename: PREFERENCES_FILENAME,
      content: text,
      markdown: text,
      bytes: stored.bytes,
      sha256: stored.sha256,
      updatedAt: toIso(saved.updated_at ?? saved.created_at),
    }
  } catch (err) {
    await store.storage.deleteStoredFile(stored.storageRelPath).catch(() => {})
    throw err
  }
}

export async function getOwnerPreferencesForProject(
  store: ContainerStore,
  projectId: string,
  expectedAccess?: string | ProjectAccessContext,
): Promise<PersonalPreferencesDoc> {
  const project = await store.getProjectOrThrow(projectId, expectedAccess)
  return getOwnerPreferences(store, project.subject)
}
