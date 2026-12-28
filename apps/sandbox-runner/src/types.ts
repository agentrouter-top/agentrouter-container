// Shared domain types, protocol contracts, and typed errors for sandboxd.

export type NetworkMode = 'none' | 'egress_allowlist'

export type ExecutorBackend = 'docker' | 'local'

export interface ExecTokenClaims {
  /** Target project identifier (also bound to workspace scope). */
  projectId: string
  /** Workspace root path (relative to sandboxRoot, or an absolute path confined inside sandboxRoot). */
  workspaceRoot: string
  /** Optional command allowlist (executable names or exact safe prefixes). Empty array denies all commands. */
  allowedCommands?: string[]
  /** Maximum permitted network mode for this execution. Defaults to 'none'. */
  networkMode: NetworkMode
  /** Token expiration time in Unix epoch seconds. */
  exp: number
  /** Token issued-at time in Unix epoch seconds. */
  iat: number
  /** Unique token identifier used for single-use / replay protection. */
  jti: string
  /** When true (default), jti is consumed on first execution and cannot be replayed. */
  singleUse?: boolean
  /** Optional Account Host worker ID for audit traceability. */
  workerId?: string
  /** Optional monotonic project lease fencing epoch. */
  leaseEpoch?: number
  /** Optional logical sandbox container identifier. */
  sandboxId?: string
}

export interface ArtifactsDiff {
  created: string[]
  modified: string[]
  deleted: string[]
}

export interface ExecStreamChunk {
  stream: 'stdout' | 'stderr'
  data: string
}

export interface ExecRequest {
  execId: string
  projectId: string
  /** Resolved, confined host path to the project's workspace root. */
  workspaceRoot: string
  /** Resolved, confined host path for command working directory (must be inside workspaceRoot). */
  cwd: string
  /** POSIX-style relative cwd inside workspaceRoot (empty string for workspace root). */
  containerRelCwd: string
  /** Shell command to execute. */
  command: string
  /** Hard execution timeout in milliseconds. */
  timeoutMs: number
  /** Maximum retained bytes per output stream before truncation. */
  maxOutputBytes: number
  /** Effective network mode (validated against token scope). */
  networkMode: NetworkMode
  /** Caller-supplied environment overrides (strictly allowlisted & scrubbed). */
  env?: Record<string, string>
  /** Optional callback for live stdout/stderr streaming. */
  onChunk?: (chunk: ExecStreamChunk) => void
}

export interface ExecResult {
  execId: string
  exitCode: number | null
  signal: NodeJS.Signals | null
  timedOut: boolean
  cancelled: boolean
  truncated: boolean
  stdout: string
  stderr: string
  durationMs: number
  artifactsDiff: ArtifactsDiff
}

export interface SandboxExecutor {
  readonly backend: ExecutorBackend
  execute(req: ExecRequest): Promise<ExecResult>
  cancel(execId: string): Promise<boolean>
  activeExecIds(): string[]
}

export type ExecNdjsonEvent =
  | { type: 'start'; execId: string; projectId: string; timestamp: string }
  | { type: 'stdout'; data: string }
  | { type: 'stderr'; data: string }
  | { type: 'heartbeat'; execId: string; elapsedMs: number }
  | ({ type: 'exit' } & ExecResult)
  | { type: 'error'; error: string; code: string }

export class SandboxError extends Error {
  readonly code: string
  readonly statusCode: number

  constructor(code: string, message: string, statusCode = 400) {
    super(message)
    this.name = 'SandboxError'
    this.code = code
    this.statusCode = statusCode
  }
}
