// Typed reusable Dual-Role Gentle Time-Awareness Guard helper (`coordinator.solo_drift` & `frontdesk.solo_drift`)
// plus `.ar-coord-role.json` sandbox marker utilities.
// Mirrors `packages/agentrouter-signals-plugin/hooks/lib/coord-discipline.mjs` (CONTRACT.md Section 3.4 & 4.4)
// so both Watch runtime and unit tests share one canonical state machine.
import { randomUUID } from 'node:crypto'
import { existsSync, openSync, readSync, closeSync } from 'node:fs'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'
import { renameWithRetry } from '../watch/state.ts'

export const COORD_ROLE_FILENAME = '.ar-coord-role.json'

export const DEFAULT_COORD_SOLO_LIMIT_SEC = 120
export const DEFAULT_COORD_SOLO_COOLDOWN_SEC = 240
export const DEFAULT_FRONTDESK_SOLO_LIMIT_SEC = 60
export const DEFAULT_FRONTDESK_SOLO_COOLDOWN_SEC = 180

export type CoordRole = 'coordinator' | 'frontdesk' | 'worker' | 'unknown'

export interface CoordRoleMarker {
  version: 1
  role: 'frontdesk' | 'coordinator' | 'worker'
  projectId?: string
  limitSec?: number
  cooldownSec?: number
}

export interface CoordDisciplineEntry {
  role: CoordRole
  isCoordinatorActive: boolean
  soloStartedAtMs: number | null
  soloToolCalls: number
  lastSoloTool: string | null
  lastDelegationAtMs: number | null
  lastNudgedAtMs: number | null
  nudgeCount: number
  updatedAtMs: number
}

export const DELEGATION_TOOLS = new Set<string>([
  'swarm',
  'teamwork',
  'invoke_subagent',
  'run_workflow',
  'post_message',
  'read_board',
  'swarm_wait',
  'send_message',
  'update_steps',
  'ask_question',
  'manage_task',
  'schedule',
  'container_dispatch_specialist',
])

export const FRONTDESK_PROGRESS_TOOLS = new Set<string>([
  'container_dispatch_specialist',
  'container_post_card',
  'container_post_milestone',
  'container_publish_deliverables',
  'container_update_studio_status',
])

export const FRONTDESK_STATUS_ONLY_TOOLS = new Set<string>([
  'container_post_text',
  'container_post_message',
])

const FILE_WRITE_TOOLS = new Set<string>([
  'write_file',
  'write_to_file',
  'edit_file',
  'replace_file_content',
  'multi_replace_file_content',
])

const DISPATCH_PATH_RE = /(?:^|[\\/])(?:\.ar-)?(?:studio-dispatch\.json|studio_dispatch\.json|studio-dispatches[\\/]|studio_dispatches[\\/])/i

export function makeInitialCoordDisciplineEntry(
  role: CoordRole = 'unknown',
  nowMs = Date.now(),
): CoordDisciplineEntry {
  return {
    role,
    isCoordinatorActive: role === 'coordinator' || role === 'frontdesk',
    soloStartedAtMs: null,
    soloToolCalls: 0,
    lastSoloTool: null,
    lastDelegationAtMs: null,
    lastNudgedAtMs: null,
    nudgeCount: 0,
    updatedAtMs: nowMs,
  }
}

export function getCoordRoleMarkerPath(sandboxDir: string): string {
  return path.join(sandboxDir, COORD_ROLE_FILENAME)
}

export async function writeCoordRoleMarker(
  sandboxDir: string,
  marker: Omit<CoordRoleMarker, 'version'>,
): Promise<string> {
  await mkdir(sandboxDir, { recursive: true })
  const targetPath = getCoordRoleMarkerPath(sandboxDir)
  const payload: CoordRoleMarker = {
    version: 1,
    role: marker.role,
    ...(marker.projectId ? { projectId: marker.projectId } : {}),
    ...(typeof marker.limitSec === 'number' && marker.limitSec > 0
      ? { limitSec: Math.floor(marker.limitSec) }
      : {}),
    ...(typeof marker.cooldownSec === 'number' && marker.cooldownSec > 0
      ? { cooldownSec: Math.floor(marker.cooldownSec) }
      : {}),
  }
  const tmpPath = `${targetPath}.tmp.${process.pid}.${Date.now()}.${randomUUID().slice(0, 8)}`
  await writeFile(tmpPath, `${JSON.stringify(payload, null, 2)}\n`, 'utf8')
  await renameWithRetry(tmpPath, targetPath)
  return targetPath
}

export async function readCoordRoleMarker(sandboxDir: string): Promise<CoordRoleMarker | null> {
  const targetPath = getCoordRoleMarkerPath(sandboxDir)
  try {
    const raw = await readFile(targetPath, 'utf8')
    const parsed = JSON.parse(raw) as Record<string, unknown>
    if (
      parsed.role !== 'frontdesk' &&
      parsed.role !== 'coordinator' &&
      parsed.role !== 'worker'
    ) {
      return null
    }
    return {
      version: 1,
      role: parsed.role,
      ...(typeof parsed.projectId === 'string' && parsed.projectId.trim()
        ? { projectId: parsed.projectId.trim() }
        : {}),
      ...(typeof parsed.limitSec === 'number' && Number.isFinite(parsed.limitSec) && parsed.limitSec > 0
        ? { limitSec: Math.floor(parsed.limitSec) }
        : {}),
      ...(typeof parsed.cooldownSec === 'number' &&
      Number.isFinite(parsed.cooldownSec) &&
      parsed.cooldownSec > 0
        ? { cooldownSec: Math.floor(parsed.cooldownSec) }
        : {}),
    }
  } catch {
    return null
  }
}

export async function clearCoordRoleMarker(sandboxDir: string): Promise<void> {
  await rm(getCoordRoleMarkerPath(sandboxDir), { force: true }).catch(() => {})
}

function readTranscriptHeadSync(transcriptPath: string, maxBytes = 4096): string {
  try {
    const fd = openSync(transcriptPath, 'r')
    try {
      const buf = Buffer.alloc(maxBytes)
      const bytesRead = readSync(fd, buf, 0, maxBytes, 0)
      return buf.subarray(0, bytesRead).toString('utf8')
    } finally {
      closeSync(fd)
    }
  } catch {
    return ''
  }
}

export interface ResolveCoordRoleInput {
  env?: Record<string, string | undefined>
  cwd?: string
  workspacePaths?: readonly string[]
  transcriptPath?: string
  artifactDirectoryPath?: string
  previousEntry?: CoordDisciplineEntry | null
  marker?: CoordRoleMarker | null
}

export interface ResolvedCoordRole {
  disabled: boolean
  role: CoordRole
  isCoordinatorActive: boolean
  limitSec: number
  cooldownSec: number
}

function parsePositiveSec(raw: string | undefined, fallback: number): number {
  if (!raw?.trim()) return fallback
  const n = Number(raw)
  if (!Number.isFinite(n) || n <= 0) return fallback
  return Math.floor(n)
}

export function resolveCoordRole(input: ResolveCoordRoleInput): ResolvedCoordRole {
  const env = input.env ?? process.env
  const coordLimit = parsePositiveSec(env.AR_COORD_SOLO_LIMIT_SEC, DEFAULT_COORD_SOLO_LIMIT_SEC)
  const coordCooldown = parsePositiveSec(
    env.AR_COORD_SOLO_COOLDOWN_SEC,
    DEFAULT_COORD_SOLO_COOLDOWN_SEC,
  )
  const frontdeskLimit = parsePositiveSec(
    env.AR_FRONTDESK_SOLO_LIMIT_SEC,
    DEFAULT_FRONTDESK_SOLO_LIMIT_SEC,
  )
  const frontdeskCooldown = parsePositiveSec(
    env.AR_FRONTDESK_SOLO_COOLDOWN_SEC,
    DEFAULT_FRONTDESK_SOLO_COOLDOWN_SEC,
  )

  // 1. Explicit disable
  if (env.AR_COORD_GUARD_ENABLED === '0') {
    return {
      disabled: true,
      role: 'unknown',
      isCoordinatorActive: false,
      limitSec: coordLimit,
      cooldownSec: coordCooldown,
    }
  }

  // 2. Explicit env override
  if (
    env.AR_COORD_ROLE === 'worker' ||
    env.AR_SWARM_ROLE === 'worker' ||
    env.ANTIGRAVITY_AGENT_ROLE === 'worker'
  ) {
    return {
      disabled: false,
      role: 'worker',
      isCoordinatorActive: false,
      limitSec: coordLimit,
      cooldownSec: coordCooldown,
    }
  }
  if (env.AR_COORD_ROLE === 'frontdesk') {
    return {
      disabled: false,
      role: 'frontdesk',
      isCoordinatorActive: true,
      limitSec: input.marker?.limitSec ?? frontdeskLimit,
      cooldownSec: input.marker?.cooldownSec ?? frontdeskCooldown,
    }
  }
  if (env.AR_COORD_ROLE === 'coordinator') {
    return {
      disabled: false,
      role: 'coordinator',
      isCoordinatorActive: true,
      limitSec: input.marker?.limitSec ?? coordLimit,
      cooldownSec: input.marker?.cooldownSec ?? coordCooldown,
    }
  }

  // 3. Sandbox role marker `.ar-coord-role.json`
  if (input.marker) {
    if (input.marker.role === 'worker') {
      return {
        disabled: false,
        role: 'worker',
        isCoordinatorActive: false,
        limitSec: coordLimit,
        cooldownSec: coordCooldown,
      }
    }
    if (input.marker.role === 'frontdesk') {
      return {
        disabled: false,
        role: 'frontdesk',
        isCoordinatorActive: true,
        limitSec: input.marker.limitSec ?? frontdeskLimit,
        cooldownSec: input.marker.cooldownSec ?? frontdeskCooldown,
      }
    }
    return {
      disabled: false,
      role: 'coordinator',
      isCoordinatorActive: true,
      limitSec: input.marker.limitSec ?? coordLimit,
      cooldownSec: input.marker.cooldownSec ?? coordCooldown,
    }
  }

  // 4. Cached worker exclusion or transcript `<swarm_worker>` sniff (first 4 KB)
  if (input.previousEntry?.role === 'worker') {
    return {
      disabled: false,
      role: 'worker',
      isCoordinatorActive: false,
      limitSec: coordLimit,
      cooldownSec: coordCooldown,
    }
  }
  if (input.transcriptPath && !input.previousEntry) {
    const head = readTranscriptHeadSync(input.transcriptPath, 4096)
    if (head.includes('<swarm_worker>')) {
      return {
        disabled: false,
        role: 'worker',
        isCoordinatorActive: false,
        limitSec: coordLimit,
        cooldownSec: coordCooldown,
      }
    }
  }

  // 5. Coordinator auto-activation
  const hasSwarmMembers = Boolean(
    input.artifactDirectoryPath &&
      existsSync(path.join(input.artifactDirectoryPath, '.system_generated', 'swarm', 'members.json')),
  )
  const isCoordinatorActive =
    hasSwarmMembers ||
    Boolean(input.previousEntry?.isCoordinatorActive) ||
    env.AR_COORD_GUARD_ENABLED === '1'

  return {
    disabled: false,
    role: isCoordinatorActive ? 'coordinator' : (input.previousEntry?.role ?? 'unknown'),
    isCoordinatorActive,
    limitSec: coordLimit,
    cooldownSec: coordCooldown,
  }
}

function matchToolName(normalizedName: string, set: ReadonlySet<string>): boolean {
  if (set.has(normalizedName)) return true
  for (const candidate of set) {
    if (
      normalizedName.endsWith(`_${candidate}`) ||
      normalizedName.endsWith(`:${candidate}`) ||
      normalizedName.endsWith(`/${candidate}`) ||
      normalizedName.endsWith(`.${candidate}`)
    ) {
      return true
    }
  }
  return false
}

export function isFrontdeskStatusOnlyTool(toolName: string, role: CoordRole): boolean {
  if (role !== 'frontdesk') return false
  const normalized = toolName.trim().toLowerCase()
  if (!normalized) return false
  return matchToolName(normalized, FRONTDESK_STATUS_ONLY_TOOLS)
}

export function isDelegationOrProgressTool(
  toolName: string,
  role: CoordRole,
  args?: Record<string, unknown>,
): boolean {
  const normalized = toolName.trim().toLowerCase()
  if (!normalized) return false
  // Guard BEFORE suffix matching `DELEGATION_TOOLS` (`post_message`): customer text status posts
  // (`container_post_text` / `container_post_message`) must NEVER reset accumulated solo work time.
  if (matchToolName(normalized, FRONTDESK_STATUS_ONLY_TOOLS)) return false
  if (matchToolName(normalized, DELEGATION_TOOLS)) return true
  if (role === 'frontdesk') {
    if (matchToolName(normalized, FRONTDESK_PROGRESS_TOOLS)) return true
    if (matchToolName(normalized, FILE_WRITE_TOOLS) && args) {
      const targetPath = String(
        args.Path ??
          args.path ??
          args.TargetFile ??
          args.targetFile ??
          args.filePath ??
          args.file_path ??
          args.AbsolutePath ??
          args.file ??
          '',
      ).replace(/\\/g, '/')
      if (DISPATCH_PATH_RE.test(targetPath)) {
        return true
      }
    }
  }
  return false
}

export function applyPostToolUse(
  entry: CoordDisciplineEntry,
  input: {
    toolName: string
    args?: Record<string, unknown>
    role: CoordRole
    nowMs?: number
  },
): CoordDisciplineEntry {
  const nowMs = input.nowMs ?? Date.now()
  if (input.role === 'worker') {
    return {
      ...entry,
      role: 'worker',
      isCoordinatorActive: false,
      soloStartedAtMs: null,
      soloToolCalls: 0,
      updatedAtMs: nowMs,
    }
  }

  if (isDelegationOrProgressTool(input.toolName, input.role, input.args)) {
    return {
      ...entry,
      role: input.role === 'unknown' ? 'coordinator' : input.role,
      isCoordinatorActive: true,
      soloStartedAtMs: null,
      soloToolCalls: 0,
      lastSoloTool: null,
      lastDelegationAtMs: nowMs,
      updatedAtMs: nowMs,
    }
  }

  // Brief customer text status updates (`container_post_text` / `container_post_message`) MUST NOT
  // wipe accumulated solo heavy-work time (`soloStartedAtMs`/`soloToolCalls`), nor falsely start
  // the solo timer when no heavy work has occurred yet.
  if (isFrontdeskStatusOnlyTool(input.toolName, input.role)) {
    return {
      ...entry,
      role: input.role,
      updatedAtMs: nowMs,
    }
  }

  return {
    ...entry,
    role: input.role,
    soloStartedAtMs: entry.soloStartedAtMs ?? nowMs,
    soloToolCalls: entry.soloToolCalls + 1,
    lastSoloTool: input.toolName,
    updatedAtMs: nowMs,
  }
}

export interface EvaluatePreInvocationResult {
  nextEntry: CoordDisciplineEntry
  nudgeMessage: string | null
  driftTopic: 'coordinator.solo_drift' | 'frontdesk.solo_drift' | null
  elapsedSec: number
}

export function formatGentleSoloAwarenessMessage(
  role: 'coordinator' | 'frontdesk',
  elapsedSec: number,
): string {
  if (role === 'frontdesk') {
    return `[信号提醒] 本轮前台处理已持续约 ${elapsedSec}s，客户正在等待回复。若后续涉及大量资料深读或长文撰写，可按需拆给后台专才并行并先给客户简明进展；若即将完成则直接收尾即可。`
  }
  return `[信号提醒] 当前主会话已连续亲自执行约 ${elapsedSec}s。如果手头事项适合拆分并行，可考虑交由 Swarm 专才或子 Agent 推进，自己保持调度视角；若正在快速收尾，按你的判断继续即可。`
}

export function evaluatePreInvocation(
  entry: CoordDisciplineEntry,
  input: {
    invocationNum: number
    role: CoordRole
    isCoordinatorActive?: boolean
    nowMs?: number
    limitSec?: number
    cooldownSec?: number
    forceGuardEnabled?: boolean
  },
): EvaluatePreInvocationResult {
  const nowMs = input.nowMs ?? Date.now()
  const role = input.role

  if (role === 'worker') {
    return {
      nextEntry: {
        ...entry,
        role: 'worker',
        isCoordinatorActive: false,
        soloStartedAtMs: null,
        soloToolCalls: 0,
        updatedAtMs: nowMs,
      },
      nudgeMessage: null,
      driftTopic: null,
      elapsedSec: 0,
    }
  }

  if (input.invocationNum === 0) {
    return {
      nextEntry: {
        ...entry,
        role,
        isCoordinatorActive: input.isCoordinatorActive ?? entry.isCoordinatorActive,
        soloStartedAtMs: null,
        soloToolCalls: 0,
        updatedAtMs: nowMs,
      },
      nudgeMessage: null,
      driftTopic: null,
      elapsedSec: 0,
    }
  }

  if (entry.soloStartedAtMs === null || entry.soloToolCalls < 1) {
    return {
      nextEntry: { ...entry, role, updatedAtMs: nowMs },
      nudgeMessage: null,
      driftTopic: null,
      elapsedSec: 0,
    }
  }

  const elapsedSec = Math.max(0, Math.floor((nowMs - entry.soloStartedAtMs) / 1000))

  if (role === 'frontdesk') {
    const limitSec = input.limitSec ?? DEFAULT_FRONTDESK_SOLO_LIMIT_SEC
    const cooldownSec = input.cooldownSec ?? DEFAULT_FRONTDESK_SOLO_COOLDOWN_SEC
    const cooldownOk =
      entry.lastNudgedAtMs === null || nowMs - entry.lastNudgedAtMs >= cooldownSec * 1000
    if (elapsedSec >= limitSec && cooldownOk) {
      return {
        nextEntry: {
          ...entry,
          role: 'frontdesk',
          isCoordinatorActive: true,
          lastNudgedAtMs: nowMs,
          nudgeCount: entry.nudgeCount + 1,
          updatedAtMs: nowMs,
        },
        nudgeMessage: formatGentleSoloAwarenessMessage('frontdesk', elapsedSec),
        driftTopic: 'frontdesk.solo_drift',
        elapsedSec,
      }
    }
  } else if (
    role === 'coordinator' &&
    (input.isCoordinatorActive || entry.isCoordinatorActive || input.forceGuardEnabled)
  ) {
    const limitSec = input.limitSec ?? DEFAULT_COORD_SOLO_LIMIT_SEC
    const cooldownSec = input.cooldownSec ?? DEFAULT_COORD_SOLO_COOLDOWN_SEC
    const cooldownOk =
      entry.lastNudgedAtMs === null || nowMs - entry.lastNudgedAtMs >= cooldownSec * 1000
    if (elapsedSec >= limitSec && cooldownOk) {
      return {
        nextEntry: {
          ...entry,
          role: 'coordinator',
          isCoordinatorActive: true,
          lastNudgedAtMs: nowMs,
          nudgeCount: entry.nudgeCount + 1,
          updatedAtMs: nowMs,
        },
        nudgeMessage: formatGentleSoloAwarenessMessage('coordinator', elapsedSec),
        driftTopic: 'coordinator.solo_drift',
        elapsedSec,
      }
    }
  }

  return {
    nextEntry: { ...entry, role, updatedAtMs: nowMs },
    nudgeMessage: null,
    driftTopic: null,
    elapsedSec,
  }
}
