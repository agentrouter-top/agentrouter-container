// Personal Long-Term Preferences Doc (`偏好与规范.md`) service.
// Backed on the owner's `shared_customer` entry in `space_files` (path = `偏好与规范.md`),
// strictly UTF-8 size-capped (<= 100 KB) and owner-isolated.
import { randomUUID } from 'node:crypto'
import { z } from 'zod'
import { withTransaction } from '../../db.ts'
import { HttpError } from '../../errors.ts'
import type { ContainerStore } from '../../store.ts'
import { toIso } from '../shared/mappers.ts'
import type { ProjectAccessContext } from '../shared/types.ts'
import { assertContainedPersonalStorageKey } from './personal-space-service.ts'

export const PREFERENCES_FILENAME = '偏好与规范.md'
export const PREFERENCES_PATH = '偏好与规范.md'
export const MAX_PREFERENCES_BYTES = 100 * 1024 // 100 KB strict cap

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
): Promise<PersonalPreferencesDoc> {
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
