// Module #19: Agent-driven `canvas_focus` resolution, path-safety validation,
// SSE broadcast, and S2-D `team_activity` trace recording (V5_MODULE_CONTRACTS.md §2).
import { randomUUID } from 'node:crypto'
import path from 'node:path'
import { z } from 'zod'
import { SafeRelativePathSchema, type ProjectEvent } from '@agentrouter-top/container-protocol'
import { HttpError } from '../../errors.ts'
import type { ContainerStore } from '../../store.ts'
import { sanitizeFeedbackText } from './feedback-sanitizer.ts'

export const CanvasFocusViewSchema = z.enum(['brief', 'doc', 'swarm', 'personal'])
export type CanvasFocusView = z.infer<typeof CanvasFocusViewSchema>

export const CanvasFocusRequestSchema = z.object({
  projectId: z.string().trim().min(1).max(128).optional(),
  view: CanvasFocusViewSchema.optional(),
  fileId: z.string().trim().min(1).max(128).optional(),
  path: z.string().trim().min(1).max(260).optional(),
  section: z.string().trim().min(1).max(256).optional(),
  page: z.number().int().positive().max(100_000).optional(),
  highlight: z.string().trim().min(1).max(500).optional(),
})
export type CanvasFocusRequest = z.input<typeof CanvasFocusRequestSchema>

export interface CanvasFocusPayload {
  focusId: string
  projectId: string
  view: CanvasFocusView
  fileId: string | null
  area: 'inputs' | 'working' | 'deliverables' | 'personal' | null
  path: string | null
  basename: string | null
  section: string | null
  page: number | null
  highlight: string | null
  issuedAt: string
}

const UNSAFE_HOST_PATH_RE =
  /(?:^[A-Za-z]:|^\/(?:Users|home|tmp|var|etc|opt|app|private|root)(?:\/|$)|^file:\/\/|^\/\/|\\|\0)/i

function validateAndNormalizeFocusPath(rawPath: string): string {
  const trimmed = rawPath.trim()
  if (!trimmed) {
    throw new HttpError(400, 'invalid_path', 'Canvas focus path cannot be empty')
  }
  if (
    UNSAFE_HOST_PATH_RE.test(trimmed) ||
    trimmed.startsWith('/') ||
    trimmed.includes('..') ||
    /[\u0000-\u001f\u007f]/.test(trimmed)
  ) {
    throw new HttpError(
      400,
      'invalid_path',
      'Canvas focus path must be a safe relative path without traversal or host prefixes',
    )
  }
  const parsed = SafeRelativePathSchema.safeParse(trimmed)
  if (!parsed.success) {
    throw new HttpError(
      400,
      'invalid_path',
      'Canvas focus path failed relative path safety validation',
    )
  }
  return parsed.data
}

function sanitizeFocusInlineField(raw: string | undefined, maxChars: number): string | null {
  if (!raw) return null
  const cleaned = sanitizeFeedbackText(raw, { maxChars }).text
  return cleaned || null
}

function buildFocusSummary(focus: CanvasFocusPayload): string {
  if (focus.basename) {
    const suffix = focus.section
      ? ` ${focus.section}`
      : focus.page !== null
        ? ` 第 ${focus.page} 页`
        : ''
    return `已在左侧打开 《${focus.basename}》${suffix}`.slice(0, 2000)
  }
  switch (focus.view) {
    case 'brief':
      return '已在左侧切换至项目简报'
    case 'swarm':
      return '已在左侧打开专家白板'
    case 'personal':
      return '已在左侧切换至个人资料空间'
    case 'doc':
    default:
      return '已在左侧切换至文档画布'
  }
}

export async function dispatchCanvasFocus(
  store: ContainerStore,
  options: {
    projectId: string
    agentId?: string
    rawBody: unknown
  },
): Promise<{
  ok: true
  focus: CanvasFocusPayload
  event: ProjectEvent
}> {
  const parsed = CanvasFocusRequestSchema.parse(options.rawBody)
  if (parsed.projectId && parsed.projectId !== options.projectId) {
    throw new HttpError(
      400,
      'project_id_mismatch',
      `Body projectId (${parsed.projectId}) does not match URL projectId (${options.projectId})`,
    )
  }

  const project = await store.getProjectOrThrow(options.projectId)
  const normalizedPath = parsed.path ? validateAndNormalizeFocusPath(parsed.path) : null

  let resolvedFileId: string | null = parsed.fileId ?? null
  let resolvedPath: string | null = normalizedPath
  let resolvedBasename: string | null = normalizedPath
    ? path.posix.basename(normalizedPath) || null
    : null
  let resolvedArea: CanvasFocusPayload['area'] =
    parsed.view === 'personal' ? 'personal' : null

  // Resolve file metadata from DB (non-fatal if view is brief/swarm/personal or clean basename)
  if (parsed.view === 'personal') {
    if (parsed.fileId) {
      const { rows } = await store.pool.query(
        `SELECT id, path, filename FROM space_files
         WHERE id = $1 AND scope = 'shared_customer' AND owner_subject = $2
         LIMIT 1`,
        [parsed.fileId, project.subject],
      )
      if (rows[0]) {
        resolvedFileId = String(rows[0].id)
        resolvedPath = String(rows[0].path)
        resolvedBasename = String(rows[0].filename)
      }
    } else if (normalizedPath) {
      const base = path.posix.basename(normalizedPath)
      const { rows } = await store.pool.query(
        `SELECT id, path, filename FROM space_files
         WHERE scope = 'shared_customer' AND owner_subject = $1
           AND (LOWER(path) = LOWER($2) OR LOWER(filename) = LOWER($3))
         ORDER BY CASE WHEN LOWER(path) = LOWER($2) THEN 0 ELSE 1 END, updated_at DESC
         LIMIT 1`,
        [project.subject, normalizedPath, base],
      )
      if (rows[0]) {
        resolvedFileId = String(rows[0].id)
        resolvedPath = String(rows[0].path)
        resolvedBasename = String(rows[0].filename)
      }
    }
  } else if (parsed.fileId || normalizedPath) {
    if (parsed.fileId) {
      const { rows } = await store.pool.query(
        `SELECT id, area, path, filename, deleted_at FROM sandbox_files
         WHERE id = $1 AND project_id = $2 AND purged_at IS NULL
         LIMIT 1`,
        [parsed.fileId, project.id],
      )
      if (rows[0]?.deleted_at) {
        throw new HttpError(404, 'file_not_found', `Sandbox file has been deleted: ${parsed.fileId}`)
      }
      if (rows[0]) {
        resolvedFileId = String(rows[0].id)
        resolvedArea = String(rows[0].area) as 'inputs' | 'working' | 'deliverables'
        resolvedPath = String(rows[0].path)
        resolvedBasename = String(rows[0].filename)
      }
    } else if (normalizedPath) {
      const base = path.posix.basename(normalizedPath)
      const { rows } = await store.pool.query(
        `SELECT id, area, path, filename FROM sandbox_files
         WHERE project_id = $1 AND purged_at IS NULL AND deleted_at IS NULL
           AND (
             LOWER(path) = LOWER($2)
             OR LOWER(area || '/' || path) = LOWER($2)
             OR LOWER(filename) = LOWER($3)
           )
         ORDER BY
           CASE
             WHEN LOWER(path) = LOWER($2) OR LOWER(area || '/' || path) = LOWER($2) THEN 0
             ELSE 1
           END,
           CASE area
             WHEN 'deliverables' THEN 0
             WHEN 'working' THEN 1
             ELSE 2
           END,
           created_at DESC
         LIMIT 1`,
        [project.id, normalizedPath, base],
      )
      if (rows[0]) {
        resolvedFileId = String(rows[0].id)
        resolvedArea = String(rows[0].area) as 'inputs' | 'working' | 'deliverables'
        resolvedPath = String(rows[0].path)
        resolvedBasename = String(rows[0].filename)
      }
    }
  }

  const inferredView: CanvasFocusView =
    parsed.view ??
    (resolvedBasename && resolvedBasename.toLowerCase() === 'readme.md' ? 'brief' : 'doc')

  if (inferredView === 'personal') {
    resolvedArea = 'personal'
  }

  const section = sanitizeFocusInlineField(parsed.section, 256)
  const highlight = sanitizeFocusInlineField(parsed.highlight, 500)

  const focus: CanvasFocusPayload = {
    focusId: `foc_${randomUUID().replace(/-/g, '').slice(0, 12)}`,
    projectId: project.id,
    view: inferredView,
    fileId: resolvedFileId,
    area: resolvedArea,
    path: resolvedPath,
    basename: resolvedBasename,
    section,
    page: parsed.page ?? null,
    highlight,
    issuedAt: new Date().toISOString(),
  }

  const summary = buildFocusSummary(focus)
  const pageTag = focus.page !== null ? `p${focus.page}` : ''
  const targetScope = `canvas_focus|done|已在左侧打开|${pageTag}`.slice(0, 256)

  // 1. Broadcast live SSE `event: canvas_focus` frame
  store.eventsBus.emit(`canvas_focus:${project.id}`, focus)

  // 2. Record 100% PostAgentEventInputSchema-valid S2-D trace row in `project_events`
  const { event } = await store.postAgentEvent(project.id, options.agentId, {
    idempotencyKey: `cf:${project.id}:${focus.focusId}`,
    actor: {
      name: '主对话',
      agentRole: 'coordinator',
      agentLabel: '主对话',
      dispatchId: focus.focusId,
    },
    payload: {
      kind: 'team_activity',
      agentRole: 'coordinator',
      agentLabel: '主对话',
      status: 'done',
      dispatchId: focus.focusId,
      taskType: 'canvas_focus',
      targetScope,
      ...(focus.fileId ? { targetFileId: focus.fileId } : {}),
      ...(focus.basename ? { targetSection: focus.basename.slice(0, 256) } : {}),
      summary,
      progress: 100,
    },
  })

  return {
    ok: true,
    focus,
    event,
  }
}

export async function emitFeedbackTraceEvent(
  store: ContainerStore,
  options: {
    projectId: string
    feedbackId: string
    agentId?: string
  },
): Promise<ProjectEvent | null> {
  // Emit 1 clean S2-D trace row (`已提交改进反馈 (不含项目原文)`)
  const { event } = await store.postAgentEvent(options.projectId, options.agentId, {
    idempotencyKey: `fb:${options.feedbackId}`,
    actor: {
      name: '主对话',
      agentRole: 'coordinator',
      agentLabel: '主对话',
      dispatchId: options.feedbackId,
    },
    payload: {
      kind: 'team_activity',
      agentRole: 'coordinator',
      agentLabel: '主对话',
      status: 'done',
      dispatchId: options.feedbackId,
      taskType: 'feedback',
      targetScope: 'feedback|done|已提交改进反馈|',
      summary: '已提交改进反馈 (不含项目原文)',
      progress: 100,
    },
  })
  return event
}
