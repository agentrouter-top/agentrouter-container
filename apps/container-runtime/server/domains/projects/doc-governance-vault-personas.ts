// Reusable Personal Vault Audience Persona Template CRUD (`vault_items`).
import { HttpError } from '../../errors.ts'
import type { ContainerStore } from '../../store.ts'
import {
  AudiencePersonaCardSchema,
  CreateVaultAudiencePersonaBodySchema,
  VAULT_AUDIENCE_PERSONA_CATEGORY,
  VAULT_AUDIENCE_PERSONA_TAG,
  type AudiencePersonaCard,
  type VaultAudiencePersonaTemplate,
} from './doc-governance-types.ts'

function extractPersonaFromVaultContent(
  content: Record<string, unknown>,
): AudiencePersonaCard | null {
  const candidate =
    content && typeof content.persona === 'object' && content.persona !== null
      ? content.persona
      : content
  const parsed = AudiencePersonaCardSchema.safeParse(candidate)
  return parsed.success ? parsed.data : null
}

export async function listVaultAudiencePersonas(
  store: ContainerStore,
  subject: string,
): Promise<VaultAudiencePersonaTemplate[]> {
  const items = await store.listVaultItems(subject)
  const out: VaultAudiencePersonaTemplate[] = []
  for (const item of items) {
    const hasTag = Array.isArray(item.tags) && item.tags.includes(VAULT_AUDIENCE_PERSONA_TAG)
    if (item.category !== VAULT_AUDIENCE_PERSONA_CATEGORY && !hasTag) continue
    const persona = extractPersonaFromVaultContent(item.content as Record<string, unknown>)
    if (!persona) continue
    out.push({
      id: item.id,
      profileId: item.profileId,
      title: item.title,
      summary: item.summary ?? null,
      tags: item.tags ?? [],
      persona,
      createdAt: item.createdAt,
      updatedAt: item.updatedAt,
    })
  }
  return out
}

export async function createVaultAudiencePersona(
  store: ContainerStore,
  subject: string,
  rawBody: unknown,
): Promise<VaultAudiencePersonaTemplate> {
  const body = CreateVaultAudiencePersonaBodySchema.parse(rawBody)
  const title =
    body.title?.trim() || body.persona.name?.trim() || body.persona.targetAudience.slice(0, 48)
  const summary =
    body.summary?.trim() ||
    [body.persona.targetAudience, body.persona.tone ? `风格：${body.persona.tone}` : '']
      .filter(Boolean)
      .join(' · ')
      .slice(0, 500)
  const mergedTags = [...new Set([VAULT_AUDIENCE_PERSONA_TAG, ...body.tags])]

  const item = await store.createVaultItem(subject, undefined, {
    category: VAULT_AUDIENCE_PERSONA_CATEGORY,
    title,
    summary: summary || undefined,
    content: {
      kind: VAULT_AUDIENCE_PERSONA_CATEGORY,
      schemaVersion: 1,
      persona: body.persona,
    },
    fileIds: [],
    tags: mergedTags,
  })

  return {
    id: item.id,
    profileId: item.profileId,
    title: item.title,
    summary: item.summary ?? null,
    tags: item.tags ?? mergedTags,
    persona: body.persona,
    createdAt: item.createdAt,
    updatedAt: item.updatedAt,
  }
}

export async function deleteVaultAudiencePersona(
  store: ContainerStore,
  subject: string,
  itemId: string,
): Promise<{ deleted: true; id: string }> {
  const { rows } = await store.pool.query(
    `SELECT id, subject, category, tags FROM vault_items WHERE id = $1`,
    [itemId],
  )
  const row = rows[0]
  if (!row) {
    throw new HttpError(
      404,
      'vault_persona_not_found',
      `Audience persona template not found: ${itemId}`,
    )
  }
  if (String(row.subject) !== subject) {
    throw new HttpError(403, 'forbidden', 'Audience persona template belongs to another account')
  }
  const tags = Array.isArray(row.tags) ? (row.tags as string[]) : []
  if (
    String(row.category) !== VAULT_AUDIENCE_PERSONA_CATEGORY &&
    !tags.includes(VAULT_AUDIENCE_PERSONA_TAG)
  ) {
    throw new HttpError(
      400,
      'invalid_vault_item_kind',
      'Vault item is not an audience persona template',
    )
  }
  await store.pool.query(`DELETE FROM vault_items WHERE id = $1 AND subject = $2`, [
    itemId,
    subject,
  ])
  return { deleted: true, id: itemId }
}
