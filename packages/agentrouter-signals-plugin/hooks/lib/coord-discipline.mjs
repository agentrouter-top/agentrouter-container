import crypto from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { resolveSpoolDir, writeJsonAtomicSafe } from './spool-reader.mjs'

const MAX_CONVERSATIONS = 100
const TRANSCRIPT_PEEK_BYTES = 16384

export const DEFAULT_COORD_SOLO_LIMIT_SEC = 120
export const DEFAULT_COORD_SOLO_COOLDOWN_SEC = 240
export const DEFAULT_FRONTDESK_SOLO_LIMIT_SEC = 60
export const DEFAULT_FRONTDESK_SOLO_COOLDOWN_SEC = 180

const VALID_ROLES = new Set(['coordinator', 'frontdesk', 'worker'])

export const DELEGATION_TOOLS = new Set([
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

export const FRONTDESK_PROGRESS_TOOLS = new Set([
  'container_dispatch_specialist',
  'container_post_card',
  'container_post_milestone',
  'container_publish_deliverables',
  'container_update_studio_status',
])

export const FRONTDESK_STATUS_ONLY_TOOLS = new Set([
  'container_post_text',
  'container_post_message',
])

const FILE_WRITE_TOOLS = new Set([
  'write_file',
  'write_to_file',
  'edit_file',
  'replace_file_content',
  'multi_replace_file_content',
])

const DISPATCH_PATH_RE = /(?:^|[\\/])(?:\.ar-)?(?:studio-dispatch\.json|studio_dispatch\.json|studio-dispatches[\\/]|studio_dispatches[\\/])/i

function parsePositiveInt(value) {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return Math.floor(value)
  }
  if (typeof value === 'string' && value.trim().length > 0) {
    const parsed = Number.parseInt(value.trim(), 10)
    if (Number.isFinite(parsed) && parsed > 0) return parsed
  }
  return null
}

export function resolveNowMs(env = process.env, explicitNowMs) {
  if (typeof explicitNowMs === 'number' && Number.isFinite(explicitNowMs)) {
    return explicitNowMs
  }
  const injected = parsePositiveInt(env?.AR_HOOK_NOW_MS)
  if (injected !== null) return injected
  return Date.now()
}

export function isGuardExplicitlyDisabled(env = process.env) {
  const raw = typeof env?.AR_COORD_GUARD_ENABLED === 'string' ? env.AR_COORD_GUARD_ENABLED.trim().toLowerCase() : ''
  return raw === '0' || raw === 'false' || raw === 'off'
}

export function isGuardForceEnabled(env = process.env) {
  const raw = typeof env?.AR_COORD_GUARD_ENABLED === 'string' ? env.AR_COORD_GUARD_ENABLED.trim().toLowerCase() : ''
  return raw === '1' || raw === 'true' || raw === 'on'
}

export function resolveCoordStatePath(hookInput, spoolDir) {
  const artifactDir =
    typeof hookInput?.artifactDirectoryPath === 'string' &&
    hookInput.artifactDirectoryPath.trim().length > 0
      ? hookInput.artifactDirectoryPath.trim()
      : ''
  if (artifactDir) {
    return path.join(artifactDir, 'scratch', '.coord_discipline.json')
  }
  return path.join(spoolDir, 'coord_discipline.json')
}

function readJsonSafe(filePath) {
  try {
    const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'))
    return parsed && typeof parsed === 'object' ? parsed : null
  } catch {
    return null
  }
}

function readRoleMarker(hookInput) {
  const candidates = []
  if (typeof hookInput?.cwd === 'string' && hookInput.cwd.trim()) {
    candidates.push(hookInput.cwd.trim())
  }
  if (Array.isArray(hookInput?.workspacePaths)) {
    for (const wp of hookInput.workspacePaths) {
      if (typeof wp === 'string' && wp.trim() && !candidates.includes(wp.trim())) {
        candidates.push(wp.trim())
      }
    }
  }
  for (const dir of candidates) {
    const markerPath = path.join(dir, '.ar-coord-role.json')
    if (!fs.existsSync(markerPath)) continue
    const parsed = readJsonSafe(markerPath)
    if (!parsed) continue
    const role = typeof parsed.role === 'string' ? parsed.role.trim().toLowerCase() : ''
    if (VALID_ROLES.has(role)) {
      return {
        role,
        limitSec: parsePositiveInt(parsed.limitSec),
        cooldownSec: parsePositiveInt(parsed.cooldownSec),
      }
    }
  }
  return null
}

function transcriptHasSwarmWorkerTag(transcriptPath) {
  if (typeof transcriptPath !== 'string' || transcriptPath.trim().length === 0) return false
  let fd
  try {
    fd = fs.openSync(transcriptPath.trim(), 'r')
    const buf = Buffer.allocUnsafe(TRANSCRIPT_PEEK_BYTES)
    const bytesRead = fs.readSync(fd, buf, 0, TRANSCRIPT_PEEK_BYTES, 0)
    if (bytesRead <= 0) return false
    const head = buf.toString('utf8', 0, bytesRead)
    if (head.includes('<swarm_worker>')) return true
    if (
      head.includes('"source":"SYSTEM"') &&
      head.includes('You have just started. Your assignment (recorded on the board as #')
    ) {
      return true
    }
    return false
  } catch {
    return false
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd)
      } catch {
        // ignore
      }
    }
  }
}

function hasSwarmMembersManifest(hookInput) {
  const artifactDir =
    typeof hookInput?.artifactDirectoryPath === 'string' &&
    hookInput.artifactDirectoryPath.trim().length > 0
      ? hookInput.artifactDirectoryPath.trim()
      : ''
  if (!artifactDir) return false
  try {
    return fs.existsSync(path.join(artifactDir, '.system_generated', 'swarm', 'members.json'))
  } catch {
    return false
  }
}

function matchToolName(normalizedName, set) {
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

function argsTargetStudioDispatch(toolArgs) {
  if (!toolArgs || typeof toolArgs !== 'object') return false
  const pathKeys = ['Path', 'path', 'TargetFile', 'targetFile', 'filePath', 'file_path', 'AbsolutePath']
  for (const key of pathKeys) {
    const val = toolArgs[key]
    if (typeof val === 'string' && DISPATCH_PATH_RE.test(val)) {
      return true
    }
  }
  return false
}

export function isFrontdeskStatusOnlyTool(toolName, role) {
  if (role !== 'frontdesk') return false
  const normalized = typeof toolName === 'string' ? toolName.trim().toLowerCase() : ''
  if (!normalized) return false
  return matchToolName(normalized, FRONTDESK_STATUS_ONLY_TOOLS)
}

export function isDelegationOrProgressTool(toolName, toolArgs, role) {
  const normalized = typeof toolName === 'string' ? toolName.trim().toLowerCase() : ''
  if (!normalized) return false
  // Guard BEFORE suffix matching `DELEGATION_TOOLS` (`post_message`): customer text status posts
  // (`container_post_text` / `container_post_message`) must NEVER reset accumulated solo work time.
  if (matchToolName(normalized, FRONTDESK_STATUS_ONLY_TOOLS)) return false
  if (matchToolName(normalized, DELEGATION_TOOLS)) return true
  if (role === 'frontdesk') {
    if (matchToolName(normalized, FRONTDESK_PROGRESS_TOOLS)) return true
    if (matchToolName(normalized, FILE_WRITE_TOOLS) && argsTargetStudioDispatch(toolArgs)) {
      return true
    }
  }
  return false
}

function defaultEntry(nowMs) {
  return {
    role: 'unknown',
    isCoordinatorActive: false,
    soloStartedAtMs: null,
    soloToolCalls: 0,
    lastSoloTool: null,
    lastDelegationAtMs: null,
    lastNudgedAtMs: null,
    nudgeCount: 0,
    transcriptChecked: false,
    markerLimitSec: null,
    markerCooldownSec: null,
    updatedAtMs: nowMs,
  }
}

function loadState(statePath) {
  const raw = readJsonSafe(statePath)
  if (raw && typeof raw.conversations === 'object' && raw.conversations !== null) {
    return raw
  }
  return { version: 1, conversations: {} }
}

function pruneConversations(conversations) {
  const keys = Object.keys(conversations)
  if (keys.length <= MAX_CONVERSATIONS) return
  keys.sort((a, b) => (conversations[a]?.updatedAtMs || 0) - (conversations[b]?.updatedAtMs || 0))
  const removeCount = keys.length - MAX_CONVERSATIONS
  for (let i = 0; i < removeCount; i += 1) {
    delete conversations[keys[i]]
  }
}

function resolveRoleIntoEntry(entry, hookInput, env) {
  // 1. Explicit env override
  const envRole = typeof env?.AR_COORD_ROLE === 'string' ? env.AR_COORD_ROLE.trim().toLowerCase() : ''
  if (VALID_ROLES.has(envRole)) {
    entry.role = envRole
    if (envRole === 'coordinator') entry.isCoordinatorActive = true
    if (envRole === 'worker') entry.isCoordinatorActive = false
    return
  }
  const swarmRole = typeof env?.AR_SWARM_ROLE === 'string' ? env.AR_SWARM_ROLE.trim().toLowerCase() : ''
  const agyRole = typeof env?.ANTIGRAVITY_AGENT_ROLE === 'string' ? env.ANTIGRAVITY_AGENT_ROLE.trim().toLowerCase() : ''
  if (swarmRole === 'worker' || agyRole === 'worker') {
    entry.role = 'worker'
    entry.isCoordinatorActive = false
    return
  }

  // 2. Sandbox role marker (.ar-coord-role.json) — solves shared `agy server` env isolation
  const marker = readRoleMarker(hookInput)
  if (marker) {
    entry.role = marker.role
    entry.markerLimitSec = marker.limitSec
    entry.markerCooldownSec = marker.cooldownSec
    if (marker.role === 'coordinator') entry.isCoordinatorActive = true
    if (marker.role === 'worker') entry.isCoordinatorActive = false
    return
  }
  entry.markerLimitSec = null
  entry.markerCooldownSec = null

  // 3. Cached worker exclusion (once worker, always worker)
  if (entry.role === 'worker') {
    entry.isCoordinatorActive = false
    return
  }

  // 4. Transcript worker exclusion (first sight only, cached)
  if (!entry.transcriptChecked && typeof hookInput?.transcriptPath === 'string' && hookInput.transcriptPath.trim()) {
    const isWorker = transcriptHasSwarmWorkerTag(hookInput.transcriptPath)
    entry.transcriptChecked = true
    if (isWorker) {
      entry.role = 'worker'
      entry.isCoordinatorActive = false
      return
    }
  }

  // 5. Coordinator auto-activation
  if (entry.role === 'unknown' || entry.role === 'coordinator') {
    if (entry.isCoordinatorActive || hasSwarmMembersManifest(hookInput) || isGuardForceEnabled(env)) {
      entry.role = 'coordinator'
      entry.isCoordinatorActive = true
    }
  }
}

function getThresholds(role, entry, env) {
  if (role === 'frontdesk') {
    const limitSec =
      entry.markerLimitSec ??
      parsePositiveInt(env?.AR_FRONTDESK_SOLO_LIMIT_SEC) ??
      DEFAULT_FRONTDESK_SOLO_LIMIT_SEC
    const cooldownSec =
      entry.markerCooldownSec ??
      parsePositiveInt(env?.AR_FRONTDESK_SOLO_COOLDOWN_SEC) ??
      DEFAULT_FRONTDESK_SOLO_COOLDOWN_SEC
    return { limitSec, cooldownSec }
  }
  const limitSec =
    entry.markerLimitSec ??
    parsePositiveInt(env?.AR_COORD_SOLO_LIMIT_SEC) ??
    DEFAULT_COORD_SOLO_LIMIT_SEC
  const cooldownSec =
    entry.markerCooldownSec ??
    parsePositiveInt(env?.AR_COORD_SOLO_COOLDOWN_SEC) ??
    DEFAULT_COORD_SOLO_COOLDOWN_SEC
  return { limitSec, cooldownSec }
}

export function buildGentleReminderMessage(role, elapsedSec) {
  if (role === 'frontdesk') {
    return `[信号提醒] 本轮前台处理已持续约 ${elapsedSec}s，客户正在等待回复。若后续涉及大量资料深读或长文撰写，可按需拆给后台专才并行并先给客户简明进展；若即将完成则直接收尾即可。`
  }
  return `[信号提醒] 当前主会话已连续亲自执行约 ${elapsedSec}s。如果手头事项适合拆分并行，可考虑交由 Swarm 专才或子 Agent 推进，自己保持调度视角；若正在快速收尾，按你的判断继续即可。`
}

function appendLocalHookSpoolEvent(spoolDir, details, env) {
  if (env?.AR_COORD_WRITE_SPOOL === '0' || env?.AR_COORD_WRITE_SPOOL === 'false') {
    return
  }
  try {
    fs.mkdirSync(spoolDir, { recursive: true })
    const spoolPath = path.join(spoolDir, 'spool.jsonl')
    const nowIso = new Date(details.nowMs).toISOString()
    const id = `sig_hook_${crypto.randomBytes(6).toString('hex')}`
    const topic = details.role === 'frontdesk' ? 'frontdesk.solo_drift' : 'coordinator.solo_drift'
    const record = {
      seq: 0,
      id,
      topic,
      severity: 'info',
      status: 'pending',
      source: 'agy_hook',
      origin: 'local_hook',
      alreadySurfacedToHook: true,
      projectId: null,
      threadId: null,
      subject: null,
      actorRole: 'system',
      actorId: 'agentrouter-signals-hook',
      title:
        details.role === 'frontdesk'
          ? `Frontdesk solo work awareness (${details.elapsedSec}s)`
          : `Coordinator solo work awareness (${details.elapsedSec}s)`,
      summary: details.message,
      payload: {
        conversationId: details.conversationId,
        role: details.role,
        elapsedSec: details.elapsedSec,
        soloToolCalls: details.soloToolCalls,
        lastSoloTool: details.lastSoloTool,
        nudgeCount: details.nudgeCount,
      },
      untrustedTelemetry: true,
      scrubApplied: true,
      createdAt: nowIso,
      updatedAt: nowIso,
    }
    fs.appendFileSync(spoolPath, `${JSON.stringify(record)}\n`, 'utf8')
  } catch {
    // fail-open
  }
}

/**
 * PostToolUse handler: tracks solo execution duration and resets on delegation/progress tools.
 * Strictly observational — never blocks or modifies tool results.
 */
export function recordPostToolUse(hookInput, options = {}) {
  const env = options.env || process.env
  if (isGuardExplicitlyDisabled(env)) return { tracked: false, reason: 'disabled' }

  const toolName =
    typeof hookInput?.toolCall?.name === 'string' ? hookInput.toolCall.name.trim() : ''
  if (!toolName) return { tracked: false, reason: 'no_tool_name' }

  const nowMs = resolveNowMs(env, options.nowMs)
  const spoolDir = options.spoolDir || resolveSpoolDir(env)
  const statePath = resolveCoordStatePath(hookInput, spoolDir)
  const conversationId =
    typeof hookInput?.conversationId === 'string' && hookInput.conversationId.trim().length > 0
      ? hookInput.conversationId.trim()
      : 'default'

  const state = loadState(statePath)
  const entry = { ...defaultEntry(nowMs), ...(state.conversations[conversationId] || {}) }
  resolveRoleIntoEntry(entry, hookInput, env)

  if (entry.role === 'worker') {
    entry.updatedAtMs = nowMs
    state.conversations[conversationId] = entry
    pruneConversations(state.conversations)
    writeJsonAtomicSafe(statePath, state)
    return { tracked: false, reason: 'worker', role: 'worker' }
  }

  const toolArgs = hookInput?.toolCall?.args
  if (isDelegationOrProgressTool(toolName, toolArgs, entry.role)) {
    if (entry.role === 'unknown') {
      entry.role = 'coordinator'
    }
    entry.isCoordinatorActive = true
    entry.soloStartedAtMs = null
    entry.soloToolCalls = 0
    entry.lastSoloTool = null
    entry.lastDelegationAtMs = nowMs
    entry.updatedAtMs = nowMs
    state.conversations[conversationId] = entry
    pruneConversations(state.conversations)
    writeJsonAtomicSafe(statePath, state)
    return { tracked: true, action: 'reset_delegation', role: entry.role }
  }

  if (isFrontdeskStatusOnlyTool(toolName, entry.role)) {
    entry.updatedAtMs = nowMs
    state.conversations[conversationId] = entry
    pruneConversations(state.conversations)
    writeJsonAtomicSafe(statePath, state)
    return {
      tracked: true,
      action: 'status_post_preserved',
      role: entry.role,
      soloToolCalls: entry.soloToolCalls,
    }
  }

  if (entry.soloStartedAtMs === null) {
    entry.soloStartedAtMs = nowMs
  }
  entry.soloToolCalls = (entry.soloToolCalls || 0) + 1
  entry.lastSoloTool = toolName
  entry.updatedAtMs = nowMs

  state.conversations[conversationId] = entry
  pruneConversations(state.conversations)
  writeJsonAtomicSafe(statePath, state)
  return {
    tracked: true,
    action: 'solo_tool',
    role: entry.role,
    soloToolCalls: entry.soloToolCalls,
  }
}

/**
 * PreInvocation handler: resets solo timer on invocationNum === 0, or emits ONE calm
 * factual awareness message if continuous solo work exceeds role threshold & cooldown passed.
 * Never blocks, never terminates, never uses multi-tier nagging.
 */
export function evaluatePreInvocationCoordGuard(hookInput, options = {}) {
  const env = options.env || process.env
  if (isGuardExplicitlyDisabled(env)) return null

  const nowMs = resolveNowMs(env, options.nowMs)
  const spoolDir = options.spoolDir || resolveSpoolDir(env)
  const statePath = resolveCoordStatePath(hookInput, spoolDir)
  const conversationId =
    typeof hookInput?.conversationId === 'string' && hookInput.conversationId.trim().length > 0
      ? hookInput.conversationId.trim()
      : 'default'
  const invocationNum =
    typeof hookInput?.invocationNum === 'number' && Number.isFinite(hookInput.invocationNum)
      ? hookInput.invocationNum
      : 0

  const state = loadState(statePath)
  const hadExisting = Object.prototype.hasOwnProperty.call(state.conversations, conversationId)
  const entry = { ...defaultEntry(nowMs), ...(state.conversations[conversationId] || {}) }
  resolveRoleIntoEntry(entry, hookInput, env)

  if (entry.role === 'worker') {
    if (!hadExisting || state.conversations[conversationId]?.role !== 'worker') {
      entry.updatedAtMs = nowMs
      state.conversations[conversationId] = entry
      pruneConversations(state.conversations)
      writeJsonAtomicSafe(statePath, state)
    }
    return null
  }

  // New user turn resets solo execution timer while preserving role & cooldown state
  if (invocationNum === 0) {
    if (entry.soloStartedAtMs !== null || entry.soloToolCalls !== 0) {
      entry.soloStartedAtMs = null
      entry.soloToolCalls = 0
      entry.lastSoloTool = null
      entry.updatedAtMs = nowMs
      state.conversations[conversationId] = entry
      pruneConversations(state.conversations)
      writeJsonAtomicSafe(statePath, state)
    }
    return null
  }

  if (entry.soloStartedAtMs === null || entry.soloToolCalls < 1) {
    return null
  }

  const eligibleFrontdesk = entry.role === 'frontdesk'
  const eligibleCoordinator =
    entry.role === 'coordinator' && (entry.isCoordinatorActive || isGuardForceEnabled(env))

  if (!eligibleFrontdesk && !eligibleCoordinator) {
    return null
  }

  const elapsedSec = Math.floor((nowMs - entry.soloStartedAtMs) / 1000)
  const { limitSec, cooldownSec } = getThresholds(entry.role, entry, env)

  if (elapsedSec < limitSec) {
    return null
  }

  if (entry.lastNudgedAtMs !== null && nowMs - entry.lastNudgedAtMs < cooldownSec * 1000) {
    return null
  }

  entry.lastNudgedAtMs = nowMs
  entry.nudgeCount = (entry.nudgeCount || 0) + 1
  entry.updatedAtMs = nowMs

  state.conversations[conversationId] = entry
  pruneConversations(state.conversations)
  writeJsonAtomicSafe(statePath, state)

  const message = buildGentleReminderMessage(entry.role, elapsedSec)
  appendLocalHookSpoolEvent(
    spoolDir,
    {
      conversationId,
      role: entry.role,
      elapsedSec,
      soloToolCalls: entry.soloToolCalls,
      lastSoloTool: entry.lastSoloTool,
      nudgeCount: entry.nudgeCount,
      message,
      nowMs,
    },
    env,
  )

  return {
    role: entry.role,
    elapsedSec,
    nudgeCount: entry.nudgeCount,
    message,
  }
}
