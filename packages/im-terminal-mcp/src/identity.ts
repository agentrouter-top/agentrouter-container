// Explicit terminal identity, credential, and optional topology loader.
// Never falls back to global/shared credential files or implicit default accounts.
import { existsSync, readFileSync } from 'node:fs'
import path from 'node:path'
import type { PublicTerminalIdentity, RoomMeta, TerminalConfig, TerminalConfigResult } from './types.ts'

export const DEFAULT_ALERT_TYPES = ['top.agentrouter.alert']
export const DEFAULT_TASK_TYPES = ['top.agentrouter.task']
export const DEFAULT_RESULT_TYPES = ['top.agentrouter.result']
export const DEFAULT_WAKING_ALERT_SEVERITIES = ['CRITICAL', 'HIGH']

export interface TerminalCliOverrides {
  envFile?: string
  homeserver?: string
  accessTokenFile?: string
  userId?: string
  deviceId?: string
  stateFile?: string
  stateDir?: string
  mediaDir?: string
  lockFile?: string
  topologyFile?: string
  subscribedAlertTypes?: string[]
  taskEventTypes?: string[]
  resultEventTypes?: string[]
  authorizedTaskSenders?: string[]
  ignoreRecoveredAlerts?: boolean
  ignoreDevAlerts?: boolean
  wakingAlertSeverities?: string[] | null
}

/**
 * Parse a simple KEY=VALUE .env file (supports comments, blank lines, quotes, optional `export`).
 */
export function parseEnvFileContent(raw: string): Record<string, string> {
  const result: Record<string, string> = {}
  for (const rawLine of raw.split(/\r?\n/)) {
    const line = rawLine.trim()
    if (!line || line.startsWith('#')) continue
    const cleaned = line.startsWith('export ') ? line.slice('export '.length).trim() : line
    const eqIndex = cleaned.indexOf('=')
    if (eqIndex <= 0) continue
    const key = cleaned.slice(0, eqIndex).trim()
    let val = cleaned.slice(eqIndex + 1).trim()
    if (
      (val.startsWith('"') && val.endsWith('"') && val.length >= 2) ||
      (val.startsWith("'") && val.endsWith("'") && val.length >= 2)
    ) {
      val = val.slice(1, -1)
    }
    if (key) result[key] = val
  }
  return result
}

function pickFirst(
  sources: Array<Record<string, string | undefined>>,
  keys: string[],
): string | undefined {
  for (const src of sources) {
    for (const key of keys) {
      const val = src[key]?.trim()
      if (val) return val
    }
  }
  return undefined
}

function pickFirstDefined(
  sources: Array<Record<string, string | undefined>>,
  keys: string[],
): string | undefined {
  for (const src of sources) {
    for (const key of keys) {
      if (src[key] !== undefined) return src[key]
    }
  }
  return undefined
}

function parseCsvList(raw: string | undefined): string[] | undefined {
  if (raw === undefined) return undefined
  const items = raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
  return items.length > 0 ? items : []
}

function parseBooleanFlag(raw: string | undefined, fallback: boolean): boolean {
  if (raw === undefined) return fallback
  const norm = raw.trim().toLowerCase()
  if (!norm) return fallback
  if (norm === '0' || norm === 'false' || norm === 'no' || norm === 'off') return false
  if (norm === '1' || norm === 'true' || norm === 'yes' || norm === 'on') return true
  return fallback
}

/**
 * Parse `IM_WAKING_ALERT_SEVERITIES` (`"CRITICAL,HIGH"` -> `['CRITICAL', 'HIGH']`;
 * `"*"` / `"all"` / `""` -> `null`, disabling severity filtering).
 */
export function parseAlertSeverities(raw: string | undefined): string[] | null | undefined {
  if (raw === undefined) return undefined
  const trimmed = raw.trim()
  if (trimmed === '' || trimmed === '*' || trimmed.toLowerCase() === 'all') {
    return null
  }
  const items = trimmed
    .split(',')
    .map((s) => s.trim().toUpperCase())
    .filter(Boolean)
  return items.length > 0 ? [...new Set(items)] : null
}

function normalizeHomeserver(raw: string): string {
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    throw new Error(`Invalid IM_HOMESERVER URL: "${raw}". Provide a valid http:// or https:// Matrix homeserver URL.`)
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new Error(`Unsupported IM_HOMESERVER protocol "${url.protocol}". Use http:// or https://.`)
  }
  return raw.replace(/\/+$/, '')
}

function resolveFilePath(filePath: string, baseDir?: string): string {
  if (path.isAbsolute(filePath)) return filePath
  return baseDir ? path.resolve(baseDir, filePath) : path.resolve(filePath)
}

/**
 * Load terminal credentials strictly from explicit CLI overrides, explicit env file
 * (`IM_TERMINAL_ENV_FILE`), or explicit `IM_*` environment variables.
 */
export function loadTerminalConfig(
  env: NodeJS.ProcessEnv = process.env,
  overrides: TerminalCliOverrides = {},
): TerminalConfigResult {
  const envFilePath = overrides.envFile?.trim() || env.IM_TERMINAL_ENV_FILE?.trim()
  let fileVars: Record<string, string> = {}
  let envFileDir: string | undefined

  if (envFilePath) {
    const resolvedEnvFile = path.resolve(envFilePath)
    envFileDir = path.dirname(resolvedEnvFile)
    try {
      const content = readFileSync(resolvedEnvFile, 'utf8')
      fileVars = parseEnvFileContent(content)
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      return {
        configured: false,
        reason: `Failed to read IM_TERMINAL_ENV_FILE (${resolvedEnvFile}): ${msg}`,
        hint: 'Check that IM_TERMINAL_ENV_FILE points to an existing readable terminal credential file.',
      }
    }
  }

  const envSources: Array<Record<string, string | undefined>> = [env]
  const fileSources: Array<Record<string, string | undefined>> = envFilePath ? [fileVars] : []

  // When IM_TERMINAL_ENV_FILE is explicitly provided, treat it as a complete, isolated
  // identity bundle (only CLI overrides may override it; never mix with inherited process.env.IM_*).
  const identitySources = envFilePath ? fileSources : envSources
  const homeserverKeys = envFilePath
    ? ['IM_HOMESERVER', 'MATRIX_HOMESERVER', 'HOMESERVER', 'homeserver']
    : ['IM_HOMESERVER']
  const tokenFileKeys = envFilePath
    ? ['IM_ACCESS_TOKEN_FILE', 'MATRIX_ACCESS_TOKEN_FILE', 'ACCESS_TOKEN_FILE']
    : ['IM_ACCESS_TOKEN_FILE']
  const tokenKeys = envFilePath
    ? ['IM_ACCESS_TOKEN', 'MATRIX_ACCESS_TOKEN', 'ACCESS_TOKEN', 'access_token']
    : ['IM_ACCESS_TOKEN']
  const userIdKeys = envFilePath ? ['IM_USER_ID', 'MATRIX_USER_ID', 'USER_ID', 'user_id'] : ['IM_USER_ID']
  const deviceIdKeys = envFilePath ? ['IM_DEVICE_ID', 'MATRIX_DEVICE_ID', 'DEVICE_ID', 'device_id'] : ['IM_DEVICE_ID']

  const homeserverRaw = overrides.homeserver?.trim() || pickFirst(identitySources, homeserverKeys)
  const tokenFileRaw = overrides.accessTokenFile?.trim() || pickFirst(identitySources, tokenFileKeys)
  let accessToken = pickFirst(identitySources, tokenKeys)

  if (tokenFileRaw) {
    const resolvedTokenFile = resolveFilePath(
      tokenFileRaw,
      overrides.accessTokenFile ? undefined : envFileDir,
    )
    try {
      accessToken = readFileSync(resolvedTokenFile, 'utf8').trim()
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err)
      return {
        configured: false,
        reason: `Failed to read IM_ACCESS_TOKEN_FILE (${resolvedTokenFile}): ${msg}`,
        hint: 'Ensure the access token file exists and is readable by this process.',
      }
    }
  }

  if (!homeserverRaw || !accessToken) {
    const missing: string[] = []
    if (!homeserverRaw) missing.push('IM_HOMESERVER')
    if (!accessToken) missing.push('IM_ACCESS_TOKEN_FILE or IM_ACCESS_TOKEN')
    return {
      configured: false,
      reason: `Terminal is not configured (missing ${missing.join(' and ')}).`,
      hint: 'Set IM_TERMINAL_ENV_FILE or explicit IM_HOMESERVER + IM_ACCESS_TOKEN_FILE (or IM_ACCESS_TOKEN). No global default account is used.',
    }
  }

  let homeserver: string
  try {
    homeserver = normalizeHomeserver(homeserverRaw)
  } catch (err) {
    return {
      configured: false,
      reason: err instanceof Error ? err.message : String(err),
      hint: 'Set IM_HOMESERVER to a valid http:// or https:// Matrix homeserver URL.',
    }
  }

  const userId = overrides.userId?.trim() || pickFirst(identitySources, userIdKeys)
  const deviceId = overrides.deviceId?.trim() || pickFirst(identitySources, deviceIdKeys)

  const resolveOptionalPath = (
    overrideVal: string | undefined,
    envKey: string,
    fileKeys: string[],
  ): string | undefined => {
    const fromOverride = overrideVal?.trim()
    if (fromOverride) return resolveFilePath(fromOverride)
    const fromEnv = pickFirst(envSources, [envKey])
    if (fromEnv) return resolveFilePath(fromEnv)
    const fromFile = pickFirst(fileSources, fileKeys)
    if (fromFile) return resolveFilePath(fromFile, envFileDir)
    return undefined
  }

  const stateFile = resolveOptionalPath(overrides.stateFile, 'IM_STATE_FILE', [
    'IM_STATE_FILE',
    'MATRIX_STATE_FILE',
    'STATE_FILE',
  ])
  const stateDir = resolveOptionalPath(overrides.stateDir, 'IM_STATE_DIR', [
    'IM_STATE_DIR',
    'MATRIX_STATE_DIR',
    'STATE_DIR',
  ])
  const mediaDir = resolveOptionalPath(overrides.mediaDir, 'IM_MEDIA_DIR', ['IM_MEDIA_DIR', 'MEDIA_DIR'])
  const lockFile = resolveOptionalPath(overrides.lockFile, 'IM_LOCK_FILE', ['IM_LOCK_FILE', 'LOCK_FILE'])
  const topologyFile = resolveOptionalPath(overrides.topologyFile, 'IM_TOPOLOGY_FILE', [
    'IM_TOPOLOGY_FILE',
    'TOPOLOGY_FILE',
  ])

  const subscribedAlertTypes =
    overrides.subscribedAlertTypes ??
    parseCsvList(
      pickFirst(envSources, ['IM_SUBSCRIBE_TYPES']) ??
        pickFirst(fileSources, ['IM_SUBSCRIBE_TYPES', 'SUBSCRIBE_TYPES']),
    ) ?? [...DEFAULT_ALERT_TYPES]

  const taskEventTypes =
    overrides.taskEventTypes ??
    parseCsvList(
      pickFirst(envSources, ['IM_TASK_TYPES']) ?? pickFirst(fileSources, ['IM_TASK_TYPES', 'TASK_TYPES']),
    ) ?? [...DEFAULT_TASK_TYPES]

  const resultEventTypes =
    overrides.resultEventTypes ??
    parseCsvList(
      pickFirst(envSources, ['IM_RESULT_TYPES']) ?? pickFirst(fileSources, ['IM_RESULT_TYPES', 'RESULT_TYPES']),
    ) ?? [...DEFAULT_RESULT_TYPES]

  const authorizedTaskSenders =
    overrides.authorizedTaskSenders ??
    parseCsvList(
      pickFirst(envSources, ['IM_TASK_SENDERS']) ?? pickFirst(fileSources, ['IM_TASK_SENDERS', 'TASK_SENDERS']),
    )

  const ignoreRecoveredAlerts =
    overrides.ignoreRecoveredAlerts ??
    parseBooleanFlag(
      pickFirstDefined(envSources, ['IM_IGNORE_RECOVERED_ALERTS']) ??
        pickFirstDefined(fileSources, ['IM_IGNORE_RECOVERED_ALERTS']),
      true,
    )

  const ignoreDevAlerts =
    overrides.ignoreDevAlerts ??
    parseBooleanFlag(
      pickFirstDefined(envSources, ['IM_IGNORE_DEV_ALERTS']) ??
        pickFirstDefined(fileSources, ['IM_IGNORE_DEV_ALERTS']),
      true,
    )

  const parsedSeverities =
    overrides.wakingAlertSeverities !== undefined
      ? overrides.wakingAlertSeverities
      : parseAlertSeverities(
          pickFirstDefined(envSources, ['IM_WAKING_ALERT_SEVERITIES']) ??
            pickFirstDefined(fileSources, ['IM_WAKING_ALERT_SEVERITIES']),
        )
  const wakingAlertSeverities =
    parsedSeverities === undefined
      ? [...DEFAULT_WAKING_ALERT_SEVERITIES]
      : parsedSeverities === null
        ? null
        : parsedSeverities.map((s) => s.trim().toUpperCase()).filter(Boolean)

  const config: TerminalConfig = {
    homeserver,
    accessToken,
    userId,
    deviceId,
    stateFile,
    stateDir,
    mediaDir,
    lockFile,
    topologyFile,
    subscribedAlertTypes,
    taskEventTypes,
    resultEventTypes,
    authorizedTaskSenders:
      authorizedTaskSenders && authorizedTaskSenders.length > 0 ? authorizedTaskSenders : undefined,
    ignoreRecoveredAlerts,
    ignoreDevAlerts,
    wakingAlertSeverities:
      wakingAlertSeverities && wakingAlertSeverities.length > 0 ? wakingAlertSeverities : null,
    source: envFilePath ? `env-file:${path.basename(envFilePath)}` : 'env',
  }

  return { configured: true, config }
}

/**
 * Derive a deterministic state file path when `stateFile` or `stateDir` is configured.
 * Returns `null` when neither is explicitly configured (in-memory only; never touches global dirs).
 */
export function resolveStateFilePath(
  config: Pick<TerminalConfig, 'stateFile' | 'stateDir'>,
  userId: string,
  deviceId: string,
): string | null {
  if (config.stateFile) return config.stateFile
  if (config.stateDir) {
    const safeUser = userId.replace(/[^A-Za-z0-9._-]/g, '_')
    const safeDevice = deviceId.replace(/[^A-Za-z0-9._-]/g, '_')
    return path.join(config.stateDir, `${safeUser}__${safeDevice}.json`)
  }
  return null
}

/**
 * Load an optional room topology JSON file (contains room IDs & aliases only, never secrets).
 */
export function loadTopologyFile(filePath?: string): Record<string, unknown> {
  if (!filePath) return {}
  const resolved = path.resolve(filePath)
  if (!existsSync(resolved)) {
    throw new Error(`Topology file not found: ${resolved}`)
  }
  const parsed: unknown = JSON.parse(readFileSync(resolved, 'utf8'))
  return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
    ? (parsed as Record<string, unknown>)
    : {}
}

function asRecord(val: unknown): Record<string, unknown> | null {
  return val && typeof val === 'object' && !Array.isArray(val) ? (val as Record<string, unknown>) : null
}

function nonEmptyStr(val: unknown): string | null {
  return typeof val === 'string' && val.trim().length > 0 ? val.trim() : null
}

/**
 * Build a roomId -> RoomMeta lookup map from an optional topology JSON object.
 */
export function buildRoomMetaMap(topology: Record<string, unknown> = {}): Map<string, RoomMeta> {
  const map = new Map<string, RoomMeta>()
  const entries: Array<[string, string, string, string | null]> = [
    ['dm', 'dm_room', 'dm_room_id', null],
    ['supply', 'supply_room', 'supply_room_id', 'supply_room_alias'],
    ['feedback', 'feedback_room', 'feedback_room_id', 'feedback_room_alias'],
    ['infra', 'infra_room', 'infra_room_id', 'infra_room_alias'],
    ['ops', 'ops_room', 'ops_room_id', 'ops_room_alias'],
  ]
  for (const [domain, nestedKey, flatIdKey, flatAliasKey] of entries) {
    const nested = asRecord(topology[nestedKey])
    const roomId = nonEmptyStr(nested?.room_id) ?? nonEmptyStr(topology[flatIdKey])
    if (!roomId) continue
    map.set(roomId, {
      domain,
      roomId,
      roomName: nonEmptyStr(nested?.name) ?? domain,
      roomAlias: nonEmptyStr(nested?.alias) ?? (flatAliasKey ? nonEmptyStr(topology[flatAliasKey]) : null),
      isDirect: Boolean(nested?.is_direct || domain === 'dm'),
    })
  }
  return map
}

/**
 * Resolve a room shortcut (`dm`, `supply`, `feedback`, `infra`, `ops`) or alias from topology JSON.
 * Returns `null` when `target` is not in the topology map.
 */
export function resolveTopologyRoomTarget(
  target: string,
  topology: Record<string, unknown> = {},
): string | null {
  const raw = target.trim()
  if (!raw || raw.startsWith('!')) return null
  const lower = raw.toLowerCase()
  const metaMap = buildRoomMetaMap(topology)
  for (const meta of metaMap.values()) {
    if (meta.domain === lower) return meta.roomId
    if (meta.roomAlias && (meta.roomAlias === raw || meta.roomAlias.startsWith(`${raw}:`))) {
      return meta.roomId
    }
  }
  return null
}

/**
 * Build a safe public identity summary (guaranteed never to contain accessToken).
 */
export function toPublicIdentity(params: {
  connected: boolean
  configured: boolean
  homeserver?: string | null
  userId?: string | null
  deviceId?: string | null
  nextBatch?: string | null
  stateFile?: string | null
  reason?: string
  hint?: string
}): PublicTerminalIdentity {
  const out: PublicTerminalIdentity = {
    connected: params.connected,
    configured: params.configured,
    homeserver: params.homeserver ?? null,
    userId: params.userId ?? null,
    deviceId: params.deviceId ?? null,
    nextBatch: params.nextBatch ?? null,
    stateFile: params.stateFile ?? null,
  }
  if (params.reason) out.reason = params.reason
  if (params.hint) out.hint = params.hint
  return out
}
