// Shared CLI config types, primitive env/arg parsers, Windows-safe entrypoint guard, and secret redaction.
import { realpathSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import type { DiagramPaletteName } from '../doc-diagram.ts'
import type { DocCitationStyle } from '../doc-engineering-types.ts'
import type {
  ParsedOperatorCliCommand,
  ParsedOperatorDigestCommand,
} from '../operator-cli.ts'
import type {
  SidecarConfig,
  SignalAckConfig,
  SignalReplyConfig,
  SignalWaitConfig,
} from '../sidecar/index.ts'
import type { BridgeToolProfile } from '../tool-profiles.ts'
import { redactSecrets, type WatchConfig } from '../watch.ts'

export interface BridgeCliConfig {
  url: string
  token: string
  agentId: string
  workDir: string
  toolProfile?: BridgeToolProfile
}

export interface WatchDrainCliConfig {
  workDir: string
  pid?: number | 'all'
  reason?: string
  wait: boolean
  timeoutMs: number
  maxWaitMs?: number
}

export interface WatchDrainCliResult {
  drained: boolean
  signaled: boolean
  timedOut?: boolean
  targetPid: number | 'all'
  markerPath: string
  elapsedMs: number
}

export interface DocAssembleCliConfig {
  sandboxDir: string
  projectConfigPath?: string
  vaultLinksPath?: string
  outputPath?: string
  manifestPath?: string
  writeManifest: boolean
  citationStyle: DocCitationStyle
  failOnMissingVaultRef: boolean
  failOnDraftVaultRef: boolean
  failOnUnresolvedFact: boolean
}

export interface DocCiCliConfig {
  sandboxDir: string
  configPath?: string
  paths?: string[]
  failOnWarn: boolean
}

export interface DocDiagramCliConfig {
  sandboxDir: string
  specPath: string
  outputSvgPath?: string
  outputMermaidPath?: string
  writeMermaid: boolean
  palette?: DiagramPaletteName
}

export type ParsedCliArgs =
  | { mode: 'run'; config: BridgeCliConfig }
  | { mode: 'watch'; config: WatchConfig }
  | { mode: 'watch-drain'; config: WatchDrainCliConfig }
  | { mode: 'sidecar'; config: SidecarConfig }
  | { mode: 'signal-wait'; config: SignalWaitConfig }
  | { mode: 'signal-ack'; config: SignalAckConfig }
  | { mode: 'signal-reply'; config: SignalReplyConfig }
  | { mode: 'doc-assemble'; config: DocAssembleCliConfig }
  | { mode: 'doc-ci'; config: DocCiCliConfig }
  | { mode: 'doc-diagram'; config: DocDiagramCliConfig }
  | ParsedOperatorCliCommand
  | ParsedOperatorDigestCommand
  | { mode: 'help' }
  | { mode: 'version' }

export function parseBoolEnv(val: string | undefined, defaultValue: boolean): boolean {
  if (val === undefined || val === '') return defaultValue
  const lower = val.trim().toLowerCase()
  if (lower === '1' || lower === 'true' || lower === 'yes' || lower === 'on') return true
  if (lower === '0' || lower === 'false' || lower === 'no' || lower === 'off') return false
  return defaultValue
}

export function parseIntArg(raw: string | undefined, fallback: number, name: string): number {
  if (raw === undefined || raw === '') return fallback
  const n = Number(raw)
  if (!Number.isFinite(n) || !Number.isInteger(n)) {
    throw new Error(`Invalid integer value for ${name}: ${raw}`)
  }
  return n
}

export function parseTopicsCsv(raw: string | undefined): string[] | undefined {
  if (!raw) return undefined
  const trimmed = raw.trim()
  if (!trimmed || trimmed === '*') return undefined
  const list = trimmed
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s.length > 0 && s !== '*')
  return list.length > 0 ? list : undefined
}

const SECRET_CLI_FLAGS = new Set([
  '--token',
  '--operator-token',
  '--admin-token',
  '--store-telemetry-token',
  '--sandboxd-token-secret',
  '--agentapi-token',
])

const SECRET_ENV_KEYS: readonly string[] = [
  'AR_BRIDGE_TOKEN',
  'AR_WATCH_BRIDGE_TOKEN',
  'AR_OPERATOR_TOKEN',
  'AR_ADMIN_TOKEN',
  'AR_STORE_TELEMETRY_TOKEN',
  'AR_SANDBOXD_TOKEN_SECRET',
  'AGENTROUTER_SANDBOXD_TOKEN_SECRET',
  'SANDBOXD_TOKEN_SECRET',
  'AR_SIGNAL_AGENTAPI_TOKEN',
  'AGENTAPI_TOKEN',
]

/**
 * Redact all known CLI flag and environment secrets from a fatal CLI error before logging or writing to stderr.
 * Supports both `--flag value` and `--flag=value` forms across bridge, operator, admin, telemetry, sandboxd, and agentapi tokens.
 */
export function redactCliFatalError(
  err: unknown,
  argv: readonly string[] = process.argv.slice(2),
  env: Record<string, string | undefined> = process.env,
): string {
  const raw = err instanceof Error ? err.message : String(err)
  const secrets: string[] = []

  for (const key of SECRET_ENV_KEYS) {
    const val = env[key]
    if (typeof val === 'string' && val.length > 0) {
      secrets.push(val)
    }
  }

  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i]!
    if (SECRET_CLI_FLAGS.has(a)) {
      const next = argv[i + 1]
      if (next) {
        secrets.push(next)
        i += 1
      }
      continue
    }
    const eqIdx = a.indexOf('=')
    if (eqIdx > 0) {
      const flag = a.slice(0, eqIdx)
      if (SECRET_CLI_FLAGS.has(flag)) {
        const val = a.slice(eqIdx + 1)
        if (val) secrets.push(val)
      }
    }
  }

  return redactSecrets(raw, secrets)
}

function normalizeEntryPath(
  rawPath: string,
  platform: NodeJS.Platform,
  realpathFn: (p: string) => string,
): string {
  const pathMod = platform === 'win32' ? path.win32 : path.posix
  let resolved = rawPath
  if (platform === 'win32') {
    // Handle fileURLToPath output on POSIX when simulating win32 paths like `/D:/foo/cli.ts`
    if (/^\/[A-Za-z]:[\\/]/.test(resolved)) {
      resolved = resolved.slice(1)
    }
    resolved = pathMod.resolve(resolved.replace(/\//g, '\\'))
  } else {
    resolved = path.resolve(resolved)
  }

  try {
    resolved = realpathFn(resolved)
  } catch {
    // Fallback to lexical path if file is virtual or inaccessible
  }

  if (platform === 'win32') {
    if (/^\/[A-Za-z]:[\\/]/.test(resolved)) {
      resolved = resolved.slice(1)
    }
    resolved = pathMod.normalize(resolved.replace(/\//g, '\\')).toLowerCase()
  }
  return resolved
}

/**
 * Determine whether this module is being executed directly as the Node CLI entrypoint.
 * Normalizes path casing on `win32` (drive letters `d:\` vs `D:\`) and resolves symlinks safely.
 */
export function isDirectCliEntrypoint(
  argv1: string | undefined,
  metaUrl: string,
  platform: NodeJS.Platform = process.platform,
  realpathFn: (p: string) => string = realpathSync,
): boolean {
  if (typeof argv1 !== 'string' || !argv1.trim()) return false
  let metaPath: string
  try {
    metaPath = fileURLToPath(metaUrl)
  } catch {
    return false
  }
  return (
    normalizeEntryPath(argv1, platform, realpathFn) ===
    normalizeEntryPath(metaPath, platform, realpathFn)
  )
}
