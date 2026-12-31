// Slash-command allowlist validation, low-rating followup copy, intake-notify rate limiting,
// and active-project quota error responses for Customer Project routes.

import type { ServerResponse } from 'node:http'
import { z } from 'zod'
import type { HttpError } from '../../errors.ts'
import { sendJson } from '../helpers.ts'

export const CollaborationModeParamSchema = z
  .string()
  .trim()
  .min(1)
  .max(64)
  .regex(/^[a-zA-Z0-9._-]+$/, 'collaborationMode must be a safe identifier')

export const SERVER_ALLOWED_SLASH_COMMANDS = Object.freeze([
  'swarm',
  'plan',
  'review',
  'brief',
  'compact',
  'clear',
] as const)

export type ServerSlashCommand = (typeof SERVER_ALLOWED_SLASH_COMMANDS)[number]

const SERVER_ALLOWED_SLASH_SET = new Set<string>(SERVER_ALLOWED_SLASH_COMMANDS)
const LEADING_SLASH_CMD_RE = /^(\s*)(\/[a-zA-Z][a-zA-Z0-9_:-]{0,31})(?=$|\s)([\s\S]*)$/

export const SLASH_COMMAND_BLOCKED_MESSAGE =
  '该系统指令由平台统一托管，已安全拦截，不会发送至底层执行器'

export function parseServerLeadingSlashCommand(body: string): {
  kind: 'allowed' | 'blocked'
  command: string
  rawToken: string
  rest: string
} | null {
  const match = String(body ?? '').match(LEADING_SLASH_CMD_RE)
  if (!match) return null
  const rawToken = match[2] ?? ''
  const command = rawToken.slice(1).toLowerCase()
  const rest = (match[3] ?? '').trim()
  return {
    kind: SERVER_ALLOWED_SLASH_SET.has(command) ? 'allowed' : 'blocked',
    command,
    rawToken,
    rest,
  }
}

export function validateCustomerMessageSlashCommand(
  body: string,
  rawSlashCommand?: unknown,
):
  | { ok: true; slashCommand: ServerSlashCommand | null }
  | { ok: false; command: string; message: string } {
  const normalizedRaw =
    typeof rawSlashCommand === 'string' && rawSlashCommand.trim()
      ? rawSlashCommand.trim().replace(/^\/+/, '').toLowerCase()
      : null

  if (normalizedRaw !== null && !SERVER_ALLOWED_SLASH_SET.has(normalizedRaw)) {
    return {
      ok: false,
      command: `/${normalizedRaw}`,
      message: SLASH_COMMAND_BLOCKED_MESSAGE,
    }
  }

  const parsed = parseServerLeadingSlashCommand(body)
  if (parsed?.kind === 'blocked') {
    return {
      ok: false,
      command: parsed.rawToken.toLowerCase(),
      message: SLASH_COMMAND_BLOCKED_MESSAGE,
    }
  }
  if (parsed?.kind === 'allowed') {
    if (normalizedRaw && normalizedRaw !== parsed.command) {
      return {
        ok: false,
        command: `/${normalizedRaw}`,
        message: SLASH_COMMAND_BLOCKED_MESSAGE,
      }
    }
    return { ok: true, slashCommand: parsed.command as ServerSlashCommand }
  }
  if (normalizedRaw) {
    return { ok: true, slashCommand: normalizedRaw as ServerSlashCommand }
  }
  return { ok: true, slashCommand: null }
}

export const LowRatingFollowupBodySchema = z.object({
  rating: z.number().int().min(1).max(3),
  ratingEventId: z.string().trim().min(1).max(128).optional(),
})

export function buildLowRatingFollowupText(rating: number): string {
  const clamped = Math.max(1, Math.min(3, Math.round(rating)))
  return `看到你刚给了 ${clamped}/5 分，方便直接告诉我哪里不够顺手吗？截个图丢给我也行，我帮你整理反馈给平台团队。`
}

export const IntakeNotifyBodySchema = z.object({
  batchId: z
    .string()
    .trim()
    .min(1)
    .max(128)
    .regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/, 'batchId must be a safe ASCII identifier'),
  fileCount: z.number().int().min(0).max(100_000).optional().default(0),
  totalBytes: z.number().int().min(0).max(Number.MAX_SAFE_INTEGER).optional().default(0),
  entry: z.enum(['concierge_drop', 'drop', 'workspace']).optional().default('concierge_drop'),
})

export const IntakeLandedFileSchema = z.object({
  fileId: z.string().trim().min(1).max(128).optional(),
  filename: z.string().trim().min(1).max(260),
  relativePath: z.string().trim().min(1).max(512).optional(),
  bytes: z.number().int().nonnegative().optional().default(0),
  mimeType: z.string().trim().min(1).max(160).optional().default('application/octet-stream'),
  area: z.enum(['inputs', 'working', 'deliverables', 'personal']).optional(),
})

export const IntakeLandedBodySchema = z.object({
  batchId: z
    .string()
    .trim()
    .min(1)
    .max(128)
    .regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/, 'batchId must be a safe ASCII identifier'),
  destination: z.enum(['project', 'personal_space']).default('project'),
  destinationLabel: z.string().trim().min(1).max(120).optional(),
  files: z.array(IntakeLandedFileSchema).min(1).max(200),
  folderNames: z.array(z.string().trim().min(1).max(120)).max(32).optional().default([]),
})

export function buildMaterialsLandedMessage(input: z.infer<typeof IntakeLandedBodySchema>): string {
  const label = input.destinationLabel || (input.destination === 'personal_space' ? '我的资料' : '当前空间')
  const names = input.files.map((f) => f.filename).slice(0, 3)
  const preview =
    input.files.length > 3 ? `${names.join('、')} 等 ${input.files.length} 份` : names.join('、')
  const folderHint =
    input.folderNames.length > 0 ? `（含目录：${input.folderNames.slice(0, 3).join('、')}）` : ''
  return `已直接放入 ${input.files.length} 份资料至「${label}」${folderHint}：${preview}。请先读取核对实际内容，给我简明核对摘要与下一步建议。`
}

const INTAKE_NOTIFY_WINDOW_MS = 60_000
const INTAKE_NOTIFY_MAX_PER_WINDOW = 5
const INTAKE_NOTIFY_MAX_KEYS = 2_000
const intakeNotifyTimestamps = new Map<string, number[]>()

export function consumeIntakeNotifyRateLimit(key: string, nowMs = Date.now()): boolean {
  const cutoff = nowMs - INTAKE_NOTIFY_WINDOW_MS
  const existing = intakeNotifyTimestamps.get(key)
  const recent = existing ? existing.filter((ts) => ts > cutoff) : []
  if (recent.length >= INTAKE_NOTIFY_MAX_PER_WINDOW) {
    intakeNotifyTimestamps.set(key, recent)
    return false
  }
  if (!existing && intakeNotifyTimestamps.size >= INTAKE_NOTIFY_MAX_KEYS) {
    for (const [k, list] of intakeNotifyTimestamps) {
      if (list.every((ts) => ts <= cutoff)) {
        intakeNotifyTimestamps.delete(k)
      }
      if (intakeNotifyTimestamps.size < INTAKE_NOTIFY_MAX_KEYS) break
    }
    if (intakeNotifyTimestamps.size >= INTAKE_NOTIFY_MAX_KEYS) {
      const oldestKey = intakeNotifyTimestamps.keys().next().value
      if (oldestKey !== undefined) intakeNotifyTimestamps.delete(oldestKey)
    }
  }
  recent.push(nowMs)
  intakeNotifyTimestamps.set(key, recent)
  return true
}

export function sendActiveProjectLimitError(res: ServerResponse, err: HttpError): void {
  sendJson(res, 403, {
    error: 'active_project_limit_reached',
    code: 'active_project_limit_reached',
    message: err.message,
    activeCount: Number(err.details?.activeCount ?? 0),
    archivedCount: Number(err.details?.archivedCount ?? 0),
    maxActiveProjects: Number(err.details?.maxActiveProjects ?? 0),
    ...(err.details?.featureKey ? { featureKey: String(err.details.featureKey) } : {}),
    ...(err.details?.currentPlanId !== undefined ? { currentPlanId: err.details.currentPlanId } : {}),
    ...(err.details?.currentPlanName !== undefined ? { currentPlanName: err.details.currentPlanName } : {}),
    ...(err.details?.requiredPlanId !== undefined ? { requiredPlanId: err.details.requiredPlanId } : {}),
    ...(err.details?.requiredPlanName !== undefined ? { requiredPlanName: err.details.requiredPlanName } : {}),
    ...(err.details?.upgradeSuggested !== undefined ? { upgradeSuggested: Boolean(err.details.upgradeSuggested) } : {}),
  })
}
