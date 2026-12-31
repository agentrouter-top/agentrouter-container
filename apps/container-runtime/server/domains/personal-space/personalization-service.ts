// Unified Layered Personalization Service (Main Assistant + Per-Space Overrides).
// Single source of truth:
//   - Main Assistant defaults (`displayName`, `replyStyle`, `reviewFirst`, `instruction`) live in
//     the owner's `偏好与规范.md` (`preferences-service.ts`, customer-only write-gate).
//   - Per-Space layered overrides (`scope: 'inherit' | 'own'`, `followStyle`, `followInstruction`,
//     independent `displayName`, optional `replyStyle` & `instruction`) live in
//     `projects.intake_data.personalization`.
import { z } from 'zod'
import { withTransaction } from '../../db.ts'
import { HttpError } from '../../errors.ts'
import type { ContainerStore } from '../../store.ts'
import type { ProjectAccessContext } from '../shared/types.ts'
import {
  getOwnerPreferences,
  putOwnerPreferences,
  type UserMemoryActorRole,
} from './preferences-service.ts'

export const REPLY_STYLES = ['balanced', 'brief', 'steps'] as const
export type ReplyStyle = (typeof REPLY_STYLES)[number]
export const ReplyStyleSchema = z.enum(REPLY_STYLES)

export const REPLY_STYLE_LABELS: Readonly<Record<ReplyStyle, string>> = Object.freeze({
  balanced: '默认均衡',
  brief: '先给结论',
  steps: '分点阅读',
})

export const PERSONALIZATION_SCOPES = ['inherit', 'own'] as const
export type PersonalizationScope = (typeof PERSONALIZATION_SCOPES)[number]

const HEADER_PREFIX = '<!-- ar-personalization:v1 '
const HEADER_RE = /^<!--\s*ar-personalization:v1\s+(\{[^\r\n]*\})\s*-->\s*(?:\r?\n)?/

export interface GlobalPersonalization {
  displayName: string
  replyStyle: ReplyStyle
  instruction: string
  reviewFirst: boolean
  updatedAt: string | null
}

export interface SpacePersonalization {
  scope: PersonalizationScope
  followStyle: boolean
  followInstruction: boolean
  displayName: string
  replyStyle: ReplyStyle
  instruction: string
}

export interface EffectivePersonalization {
  displayName: string
  replyStyle: ReplyStyle
  instruction: string
  reviewFirst: boolean
  scope: PersonalizationScope
  followStyle: boolean
  followInstruction: boolean
}

export interface PersonalizationFollower {
  projectId: string
  title: string
  fields: string[]
}

export interface PersonalizationView {
  global: GlobalPersonalization
  space: SpacePersonalization | null
  effective: EffectivePersonalization
  followers: PersonalizationFollower[]
}

export const UpdateGlobalPersonalizationSchema = z.object({
  displayName: z.string().trim().max(40).optional(),
  replyStyle: ReplyStyleSchema.optional(),
  instruction: z.string().max(90 * 1024).optional(),
  reviewFirst: z.boolean().optional(),
  reset: z.boolean().optional(),
})

export const UpdateSpacePersonalizationSchema = z.object({
  scope: z.enum(PERSONALIZATION_SCOPES).optional(),
  followStyle: z.boolean().optional(),
  followInstruction: z.boolean().optional(),
  displayName: z.string().trim().max(40).optional(),
  replyStyle: ReplyStyleSchema.optional(),
  instruction: z.string().max(16 * 1024).optional(),
  reset: z.boolean().optional(),
})

const RawHeaderMetaSchema = z.object({
  displayName: z.string().trim().max(40).optional(),
  replyStyle: ReplyStyleSchema.optional(),
  reviewFirst: z.boolean().optional(),
})

export function parseGlobalPersonalizationFromMarkdown(
  rawMarkdown: string,
  updatedAt: string | null = null,
): GlobalPersonalization {
  const src = String(rawMarkdown || '')
  const match = src.match(HEADER_RE)
  let displayName = ''
  let replyStyle: ReplyStyle = 'balanced'
  let reviewFirst = false
  let instruction = src

  if (match) {
    instruction = src.slice(match[0].length)
    try {
      const parsed = RawHeaderMetaSchema.safeParse(JSON.parse(match[1]!))
      if (parsed.success) {
        displayName = parsed.data.displayName ?? ''
        replyStyle = parsed.data.replyStyle ?? 'balanced'
        reviewFirst = Boolean(parsed.data.reviewFirst)
      }
    } catch {
      // Malformed header falls back cleanly to defaults without losing user body
    }
  }

  return {
    displayName,
    replyStyle,
    instruction: instruction.replace(/^\n+/, '').trimEnd(),
    reviewFirst,
    updatedAt,
  }
}

export function serializeGlobalPersonalizationToMarkdown(input: {
  displayName: string
  replyStyle: ReplyStyle
  instruction: string
  reviewFirst: boolean
}): string {
  const cleanName = String(input.displayName || '').trim().slice(0, 40)
  const cleanStyle: ReplyStyle = REPLY_STYLES.includes(input.replyStyle) ? input.replyStyle : 'balanced'
  const reviewFirst = Boolean(input.reviewFirst)
  const body = String(input.instruction || '').replace(/\r\n?/g, '\n').trim()
  const isDefaultMeta = !cleanName && cleanStyle === 'balanced' && !reviewFirst
  if (isDefaultMeta) return body
  const metaJson = JSON.stringify({
    ...(cleanName ? { displayName: cleanName } : {}),
    replyStyle: cleanStyle,
    ...(reviewFirst ? { reviewFirst: true } : {}),
  })
  const header = `${HEADER_PREFIX}${metaJson} -->`
  return body ? `${header}\n\n${body}` : header
}

export function normalizeSpacePersonalization(raw: unknown): SpacePersonalization {
  const obj = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {}
  const scope: PersonalizationScope = obj.scope === 'own' ? 'own' : 'inherit'
  let followStyle = typeof obj.followStyle === 'boolean' ? obj.followStyle : true
  let followInstruction = typeof obj.followInstruction === 'boolean' ? obj.followInstruction : false
  if (scope === 'own') {
    followStyle = false
    followInstruction = false
  } else if (!followStyle && !followInstruction) {
    // Matches D2.30: unchecking the last inherited item automatically switches space to independent mode
    return {
      scope: 'own',
      followStyle: false,
      followInstruction: false,
      displayName: typeof obj.displayName === 'string' ? obj.displayName.trim().slice(0, 40) : '',
      replyStyle: REPLY_STYLES.includes(obj.replyStyle as ReplyStyle)
        ? (obj.replyStyle as ReplyStyle)
        : 'balanced',
      instruction: typeof obj.instruction === 'string' ? obj.instruction.trim().slice(0, 16 * 1024) : '',
    }
  }

  return {
    scope,
    followStyle,
    followInstruction,
    displayName: typeof obj.displayName === 'string' ? obj.displayName.trim().slice(0, 40) : '',
    replyStyle: REPLY_STYLES.includes(obj.replyStyle as ReplyStyle)
      ? (obj.replyStyle as ReplyStyle)
      : 'balanced',
    instruction: typeof obj.instruction === 'string' ? obj.instruction.trim().slice(0, 16 * 1024) : '',
  }
}

export function resolveEffectivePersonalization(
  global: GlobalPersonalization,
  space: SpacePersonalization | null,
  fallbackTitle = '主助理',
): EffectivePersonalization {
  if (!space) {
    return {
      displayName: global.displayName || fallbackTitle,
      replyStyle: global.replyStyle,
      instruction: global.instruction,
      reviewFirst: global.reviewFirst,
      scope: 'own',
      followStyle: false,
      followInstruction: false,
    }
  }
  const inheritStyle = space.scope === 'inherit' && space.followStyle
  const inheritInstruction = space.scope === 'inherit' && space.followInstruction
  return {
    displayName: space.displayName || fallbackTitle,
    replyStyle: inheritStyle ? global.replyStyle : space.replyStyle,
    instruction: inheritInstruction ? global.instruction : space.instruction,
    reviewFirst: global.reviewFirst,
    scope: space.scope,
    followStyle: inheritStyle,
    followInstruction: inheritInstruction,
  }
}

export function formatEffectivePersonalizationForPrompt(
  global: GlobalPersonalization,
  space: SpacePersonalization | null,
  spaceTitle?: string,
): string {
  const eff = resolveEffectivePersonalization(global, space, spaceTitle || '当前空间')
  const lines: string[] = []
  if (eff.replyStyle !== 'balanced') {
    const styleHint =
      eff.replyStyle === 'brief'
        ? '先给结论：首句直接交代结论与下一步，减少铺垫。'
        : '分点阅读：使用简明编号分点陈述要点与动作。'
    lines.push(`- 回复方式偏好：${REPLY_STYLE_LABELS[eff.replyStyle]}（${styleHint}）`)
  }
  if (space && (!space.followInstruction || space.scope === 'own') && eff.instruction.trim()) {
    lines.push(`- 本空间独立补充说明：${eff.instruction.trim()}`)
  }
  if (lines.length === 0) return ''
  return `## 对话个性化生效配置\n${lines.join('\n')}`
}

async function listPersonalizationFollowers(
  store: ContainerStore,
  ownerSubject: string,
): Promise<PersonalizationFollower[]> {
  const { rows } = await store.pool.query(
    `SELECT id, title, kind, intake_data
     FROM projects
     WHERE subject = $1
       AND purged_at IS NULL
       AND status NOT IN ('cancelled', 'completed')
       AND COALESCE(kind, 'space') <> 'main'
     ORDER BY updated_at DESC
     LIMIT 60`,
    [ownerSubject],
  )
  const followers: PersonalizationFollower[] = []
  for (const row of rows) {
    const intake =
      row.intake_data && typeof row.intake_data === 'object'
        ? (row.intake_data as Record<string, unknown>)
        : {}
    const space = normalizeSpacePersonalization(intake.personalization)
    if (space.scope !== 'inherit') continue
    const fields: string[] = []
    if (space.followStyle) fields.push('回复方式')
    if (space.followInstruction) fields.push('补充说明')
    if (fields.length > 0) {
      followers.push({
        projectId: String(row.id),
        title: String(row.title || '未命名空间'),
        fields,
      })
    }
  }
  return followers
}

export async function getGlobalPersonalization(
  store: ContainerStore,
  ownerSubject: string,
): Promise<GlobalPersonalization> {
  const doc = await getOwnerPreferences(store, ownerSubject)
  return parseGlobalPersonalizationFromMarkdown(doc.markdown, doc.updatedAt)
}

export async function getPersonalizationView(
  store: ContainerStore,
  ownerSubject: string,
  options?: { projectId?: string; expectedAccess?: string | ProjectAccessContext },
): Promise<PersonalizationView> {
  const global = await getGlobalPersonalization(store, ownerSubject)
  const followers = await listPersonalizationFollowers(store, ownerSubject)
  if (!options?.projectId) {
    return {
      global,
      space: null,
      effective: resolveEffectivePersonalization(global, null, '主助理'),
      followers,
    }
  }

  const project = await store.getProjectOrThrow(options.projectId, options.expectedAccess)
  if (project.kind === 'main') {
    return {
      global,
      space: null,
      effective: resolveEffectivePersonalization(global, null, '主助理'),
      followers,
    }
  }

  const rawOverride =
    project.intakeData && typeof project.intakeData === 'object'
      ? (project.intakeData as Record<string, unknown>).personalization
      : undefined
  const space = normalizeSpacePersonalization(rawOverride)
  return {
    global,
    space,
    effective: resolveEffectivePersonalization(global, space, project.title || '当前空间'),
    followers,
  }
}

export async function putGlobalPersonalization(
  store: ContainerStore,
  ownerSubject: string,
  rawBody: unknown,
  options?: { actorRole?: UserMemoryActorRole },
): Promise<PersonalizationView> {
  const body = UpdateGlobalPersonalizationSchema.parse(rawBody ?? {})
  const current = await getGlobalPersonalization(store, ownerSubject)
  const next = body.reset
    ? { displayName: '', replyStyle: 'balanced' as ReplyStyle, instruction: '', reviewFirst: false }
    : {
        displayName: body.displayName !== undefined ? body.displayName : current.displayName,
        replyStyle: body.replyStyle !== undefined ? body.replyStyle : current.replyStyle,
        instruction: body.instruction !== undefined ? body.instruction : current.instruction,
        reviewFirst: body.reviewFirst !== undefined ? body.reviewFirst : current.reviewFirst,
      }
  const markdown = serializeGlobalPersonalizationToMarkdown(next)
  await putOwnerPreferences(store, ownerSubject, { markdown }, options)
  return getPersonalizationView(store, ownerSubject)
}

export async function putProjectPersonalization(
  store: ContainerStore,
  projectId: string,
  expectedAccess: string | ProjectAccessContext,
  rawBody: unknown,
): Promise<PersonalizationView> {
  const body = UpdateSpacePersonalizationSchema.parse(rawBody ?? {})
  const project = await store.getProjectOrThrow(projectId, expectedAccess)

  if (project.kind === 'main') {
    return putGlobalPersonalization(store, project.subject, body, { actorRole: 'customer' })
  }

  const rawCurrent =
    project.intakeData && typeof project.intakeData === 'object'
      ? (project.intakeData as Record<string, unknown>).personalization
      : undefined
  const current = normalizeSpacePersonalization(rawCurrent)

  const nextNormalized = body.reset
    ? null
    : normalizeSpacePersonalization({
        scope: body.scope !== undefined ? body.scope : current.scope,
        followStyle: body.followStyle !== undefined ? body.followStyle : current.followStyle,
        followInstruction:
          body.followInstruction !== undefined ? body.followInstruction : current.followInstruction,
        displayName: body.displayName !== undefined ? body.displayName : current.displayName,
        replyStyle: body.replyStyle !== undefined ? body.replyStyle : current.replyStyle,
        instruction: body.instruction !== undefined ? body.instruction : current.instruction,
      })

  await withTransaction(store.pool, async (client) => {
    const projRes = await client.query(`SELECT * FROM projects WHERE id = $1 FOR UPDATE`, [
      projectId,
    ])
    if (!projRes.rows[0]) {
      throw new HttpError(404, 'project_not_found', `Project not found: ${projectId}`)
    }
    if (projRes.rows[0].purged_at) {
      throw new HttpError(409, 'project_purged', `Project ${projectId} has been purged`)
    }
    if (nextNormalized === null) {
      await client.query(
        `UPDATE projects
         SET intake_data = COALESCE(intake_data, '{}'::jsonb) - 'personalization',
             updated_at = NOW()
         WHERE id = $1`,
        [projectId],
      )
    } else {
      await client.query(
        `UPDATE projects
         SET intake_data = jsonb_set(COALESCE(intake_data, '{}'::jsonb), '{personalization}', $2::jsonb, true),
             updated_at = NOW()
         WHERE id = $1`,
        [projectId, JSON.stringify(nextNormalized)],
      )
    }
  })

  return getPersonalizationView(store, project.subject, { projectId, expectedAccess })
}
