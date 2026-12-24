import { randomUUID } from 'node:crypto'
import {
  CreateVaultProfileInputSchema,
  UpsertVaultItemInputSchema,
  type VaultItem,
  type VaultProfile,
} from '@agentrouter-top/container-protocol'
import { withTransaction } from '../../db.ts'
import { HttpError } from '../../errors.ts'
import { mapVaultItem, mapVaultProfile } from '../shared/mappers.ts'
import type { StoreDomainContext } from '../shared/types.ts'

export class VaultDomain {
  private readonly ctx: StoreDomainContext

  constructor(ctx: StoreDomainContext) {
    this.ctx = ctx
  }

  async listVaultProfiles(subject: string): Promise<VaultProfile[]> {
    const { rows } = await this.ctx.pool.query(
      `SELECT * FROM vault_profiles WHERE subject = $1 ORDER BY created_at DESC`,
      [subject],
    )
    return rows.map(mapVaultProfile)
  }

  async createVaultProfile(subject: string, rawBody: unknown): Promise<VaultProfile> {
    const body = CreateVaultProfileInputSchema.parse(rawBody)
    const id = `vpf_${randomUUID().slice(0, 12)}`
    const { rows } = await this.ctx.pool.query(
      `INSERT INTO vault_profiles (
         id, subject, container_id, profile_type, name, description, metadata, created_at, updated_at
       ) VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, NOW(), NOW())
       RETURNING *`,
      [
        id,
        subject,
        this.ctx.container.id,
        body.profileType,
        body.name,
        body.description ?? null,
        JSON.stringify(body.metadata),
      ],
    )
    return mapVaultProfile(rows[0]!)
  }

  async getVaultProfileWithItems(
    subject: string,
    profileId: string,
  ): Promise<{ profile: VaultProfile; items: VaultItem[] }> {
    const profRes = await this.ctx.pool.query(`SELECT * FROM vault_profiles WHERE id = $1`, [profileId])
    if (!profRes.rows[0]) {
      throw new HttpError(404, 'vault_profile_not_found', `Vault profile not found: ${profileId}`)
    }
    const profile = mapVaultProfile(profRes.rows[0])
    if (profile.subject !== subject) {
      throw new HttpError(403, 'forbidden', 'Vault profile belongs to another subject')
    }
    const itemsRes = await this.ctx.pool.query(
      `SELECT * FROM vault_items WHERE profile_id = $1 ORDER BY created_at ASC`,
      [profileId],
    )
    return { profile, items: itemsRes.rows.map(mapVaultItem) }
  }

  async listVaultItems(subject: string, profileId?: string): Promise<VaultItem[]> {
    if (profileId) {
      const { items } = await this.getVaultProfileWithItems(subject, profileId)
      return items
    }
    const { rows } = await this.ctx.pool.query(
      `SELECT * FROM vault_items WHERE subject = $1 ORDER BY created_at DESC`,
      [subject],
    )
    return rows.map(mapVaultItem)
  }

  async createVaultItem(
    subject: string,
    profileId: string | undefined,
    rawBody: unknown,
  ): Promise<VaultItem> {
    const body = UpsertVaultItemInputSchema.parse(rawBody)

    return withTransaction(this.ctx.pool, async (client) => {
      let resolvedProfileId = profileId
      if (resolvedProfileId) {
        const profRes = await client.query(`SELECT subject FROM vault_profiles WHERE id = $1`, [
          resolvedProfileId,
        ])
        if (!profRes.rows[0]) {
          throw new HttpError(404, 'vault_profile_not_found', `Vault profile not found: ${resolvedProfileId}`)
        }
        if (profRes.rows[0].subject !== subject) {
          throw new HttpError(403, 'forbidden', 'Vault profile belongs to another subject')
        }
      } else {
        const existing = await client.query(
          `SELECT id FROM vault_profiles WHERE subject = $1 ORDER BY created_at ASC LIMIT 1`,
          [subject],
        )
        if (existing.rows[0]) {
          resolvedProfileId = existing.rows[0].id as string
        } else {
          resolvedProfileId = `vpf_${randomUUID().slice(0, 12)}`
          await client.query(
            `INSERT INTO vault_profiles (
               id, subject, container_id, profile_type, name, metadata, created_at, updated_at
             ) VALUES ($1, $2, $3, $4, $5, '{}'::jsonb, NOW(), NOW())`,
            [
              resolvedProfileId,
              subject,
              this.ctx.container.id,
              this.ctx.container.vaultSchema?.profileType ?? 'default',
              `${subject} Vault`,
            ],
          )
        }
      }

      const id = `vit_${randomUUID().slice(0, 12)}`
      const { rows } = await client.query(
        `INSERT INTO vault_items (
           id, profile_id, subject, category, title, summary, content, file_ids, tags, verified, expires_at, created_at, updated_at
         ) VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8::jsonb, $9::jsonb, TRUE, $10, NOW(), NOW())
         RETURNING *`,
        [
          id,
          resolvedProfileId,
          subject,
          body.category,
          body.title,
          body.summary ?? null,
          JSON.stringify(body.content),
          JSON.stringify(body.fileIds),
          JSON.stringify(body.tags),
          body.expiresAt ?? null,
        ],
      )
      return mapVaultItem(rows[0]!)
    })
  }

}
