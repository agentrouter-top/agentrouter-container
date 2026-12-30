// Explicit terminal identity and credential loader.
// Never falls back to global/shared credential files or implicit default accounts.
import { readFileSync } from 'node:fs'
import path from 'node:path'
import type { PublicTerminalIdentity, TerminalConfig, TerminalConfigResult } from './types.ts'

export const DEFAULT_ALERT_TYPES = ['top.agentrouter.alert']
export const DEFAULT_TASK_TYPES = ['top.agentrouter.task']
export const DEFAULT_RESULT_TYPES = ['top.agentrouter.result']

export interface TerminalCliOverrides {
  envFile?: string
  homeserver?: string
  accessTokenFile?: string
  userId?: string
  deviceId?: string
  stateFile?: string
  stateDir?: string
  subscribedAlertTypes?: string[]
  taskEventTypes?: string[]
  resultEventTypes?: string[]
  authorizedTaskSenders?: string[]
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

function parseCsvList(raw: string | undefined): string[] | undefined {
  if (raw === undefined) return undefined
  const items = raw
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean)
  return items.length > 0 ? items : []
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

  const stateFileRaw =
    overrides.stateFile?.trim() ||
    pickFirst(envSources, ['IM_STATE_FILE']) ||
    pickFirst(fileSources, ['IM_STATE_FILE', 'MATRIX_STATE_FILE', 'STATE_FILE'])

  const stateDirRaw =
    overrides.stateDir?.trim() ||
    pickFirst(envSources, ['IM_STATE_DIR']) ||
    pickFirst(fileSources, ['IM_STATE_DIR', 'MATRIX_STATE_DIR', 'STATE_DIR'])

  const stateFile = stateFileRaw
    ? resolveFilePath(
        stateFileRaw,
        overrides.stateFile || pickFirst(envSources, ['IM_STATE_FILE']) ? undefined : envFileDir,
      )
    : undefined

  const stateDir = stateDirRaw
    ? resolveFilePath(
        stateDirRaw,
        overrides.stateDir || pickFirst(envSources, ['IM_STATE_DIR']) ? undefined : envFileDir,
      )
    : undefined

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

  const config: TerminalConfig = {
    homeserver,
    accessToken,
    userId,
    deviceId,
    stateFile,
    stateDir,
    subscribedAlertTypes,
    taskEventTypes,
    resultEventTypes,
    authorizedTaskSenders:
      authorizedTaskSenders && authorizedTaskSenders.length > 0 ? authorizedTaskSenders : undefined,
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
