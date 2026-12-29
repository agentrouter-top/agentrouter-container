// Public constants, DTO interfaces, and `SandboxdClientError` for the `sandboxd` Watch client.

export const SANDBOXD_TOKEN_ALG = 'HS256'
export const SANDBOXD_TOKEN_TYP = 'AR-SBX'
export const SANDBOXD_MIN_SECRET_BYTES = 16
export const DEFAULT_SANDBOXD_ENDPOINT = 'http://127.0.0.1:8090'
export const DEFAULT_SANDBOXD_HEALTH_TTL_MS = 15_000
export const DEFAULT_SANDBOXD_HEALTH_TIMEOUT_MS = 3_000
export const DEFAULT_SANDBOXD_TIMEOUT_MS = 120_000
export const DEFAULT_SANDBOXD_TOKEN_TTL_SEC = 300
export const MAX_SANDBOXD_TOKEN_TTL_SEC = 3_600
export const DEFAULT_SANDBOXD_MAX_OUTPUT_BYTES = 4 * 1024 * 1024

export type SandboxdNetworkMode = 'none' | 'egress_allowlist'

export interface SandboxdWatchConfig {
  enabled: boolean
  strict: boolean
  endpoint: string
  socketPath?: string
  tokenSecret?: string
  networkMode: SandboxdNetworkMode
  defaultTimeoutMs: number
  healthTtlMs: number
  healthTimeoutMs: number
  tokenTtlSec: number
  sandboxRoot?: string
}

export interface SandboxdHealthStatus {
  healthy: boolean
  checkedAtMs: number
  backend?: 'docker' | 'local' | string
  activeExecs?: number
  maxConcurrentExecs?: number
  uptimeSec?: number
  error?: string
  code?: string
}

export interface SandboxdArtifactsDiff {
  created: string[]
  modified: string[]
  deleted: string[]
}

export interface SandboxdExecResult {
  execId: string
  exitCode: number | null
  signal: NodeJS.Signals | null
  timedOut: boolean
  cancelled: boolean
  truncated: boolean
  stdout: string
  stderr: string
  durationMs: number
  artifactsDiff: SandboxdArtifactsDiff
}

export interface SandboxdExecInput {
  projectId: string
  workspaceRoot: string
  command: string
  cwd?: string
  timeoutMs?: number
  maxOutputBytes?: number
  networkMode?: SandboxdNetworkMode
  env?: Record<string, string>
  allowedCommands?: string[]
  workerId?: string
  leaseEpoch?: number
  sandboxId?: string
  stream?: boolean
  signal?: AbortSignal
  onStart?: (info: { execId: string; projectId: string; timestamp: string }) => void
  onStdout?: (chunk: string) => void
  onStderr?: (chunk: string) => void
  onHeartbeat?: (info: { execId: string; elapsedMs: number }) => void
}

export interface SignSandboxdTokenInput {
  projectId: string
  workspaceRoot: string
  networkMode?: SandboxdNetworkMode
  ttlSec?: number
  jti?: string
  singleUse?: boolean
  allowedCommands?: string[]
  workerId?: string
  leaseEpoch?: number
  sandboxId?: string
  nowMs?: number
}

export type SandboxdErrorCode =
  | 'SANDBOXD_SECRET_MISSING'
  | 'SANDBOXD_SECRET_WEAK'
  | 'SANDBOXD_UNAVAILABLE'
  | 'SANDBOXD_HTTP_ERROR'
  | 'SANDBOXD_EXEC_ERROR'
  | 'SANDBOXD_STRICT_REJECTED'

export interface SandboxdClientOptions {
  config: SandboxdWatchConfig
  fetchImpl?: typeof fetch
  nowFn?: () => number
  /** Extra deadline grace added on top of exec timeoutMs (default: 15_000ms). */
  requestTimeoutOverheadMs?: number
}

export class SandboxdClientError extends Error {
  readonly code: SandboxdErrorCode
  readonly statusCode?: number
  readonly retryable: boolean

  constructor(
    code: SandboxdErrorCode,
    message: string,
    options?: { statusCode?: number; retryable?: boolean },
  ) {
    super(message)
    this.name = 'SandboxdClientError'
    this.code = code
    this.statusCode = options?.statusCode
    this.retryable = options?.retryable ?? false
  }
}
