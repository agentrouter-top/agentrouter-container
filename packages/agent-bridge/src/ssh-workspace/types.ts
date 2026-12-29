// Core types, ssh2-compatible transport contracts, tool DTOs, and error classes for ssh-workspace.

export type SshHostKeyMode = 'strict' | 'off_test_only'
export type SshPolicyMode = 'read_only' | 'approval_gated' | 'trusted_operator'
export type SshActionTier = 'read_only' | 'approval_required' | 'denied'
export type SshRiskLevel = 'low' | 'medium' | 'high' | 'critical'

export interface SshWorkspaceTarget {
  /** Stable logical identifier (optional; defaults to `user@host:port`). */
  id?: string
  host: string
  port?: number
  username: string
  /** Absolute POSIX root directory on the remote host that confines all workspace file ops. */
  workspaceRoot: string
  /** Private key PEM / OpenSSH key buffer or string (NEVER logged or stored in pool keys). */
  privateKey?: string | Buffer
  /** Path to local private key file (used by OpenSSH mux driver or external loader). */
  privateKeyPath?: string
  /** Optional passphrase for encrypted private key (NEVER logged). */
  passphrase?: string
  /** Optional SSH agent socket path (e.g. process.env.SSH_AUTH_SOCK). */
  agentSocket?: string
  /** Strict host-key verification mode; defaults to `'strict'` (NEVER blind TOFU in prod). */
  strictHostKeyChecking?: SshHostKeyMode
  /** Pinned SHA-256 host key fingerprints (`SHA256:<base64>` or 64-char hex). */
  pinnedHostKeyFingerprints?: readonly string[]
  /** Optional path to OpenSSH `known_hosts` file for strict host-key verification. */
  knownHostsPath?: string
  /** Optional inline OpenSSH `known_hosts` lines (useful for managed registries & tests). */
  knownHostsEntries?: readonly string[]
  /** Connection handshake timeout in ms (default 15_000). */
  readyTimeoutMs?: number
  /** Keepalive interval in ms (default 15_000). */
  keepaliveIntervalMs?: number
  /** Missed keepalives before marking connection dead (default 3). */
  keepaliveCountMax?: number
}

export interface SshActionApproval {
  token: string
  approvalCardId?: string
  rollbackCommand?: string
  reason?: string
}

export interface SshActionClassification {
  action:
    | 'ssh_read_file'
    | 'ssh_list_dir'
    | 'ssh_search'
    | 'ssh_edit_file'
    | 'ssh_write_file'
    | 'ssh_exec'
  tier: SshActionTier
  riskLevel: SshRiskLevel
  reason: string
  previewSummary: string
}

export interface SshApprovalVerifyRequest {
  target: Pick<SshWorkspaceTarget, 'id' | 'host' | 'port' | 'username' | 'workspaceRoot'>
  classification: SshActionClassification
  approval: SshActionApproval
}

export interface SshApprovalVerifyResult {
  approved: boolean
  reason?: string
  approvedBy?: string
}

export type SshApprovalVerifier = (
  req: SshApprovalVerifyRequest,
) => Promise<SshApprovalVerifyResult> | SshApprovalVerifyResult

export interface SshExecOptions {
  cwd?: string
  env?: Record<string, string>
  timeoutMs?: number
  maxOutputBytes?: number
  signal?: AbortSignal
  extraSecrets?: readonly string[]
}

export interface SshExecResult {
  exitCode: number
  stdout: string
  stderr: string
  truncated: boolean
  timedOut: boolean
  durationMs: number
}

export interface SshStatEntry {
  size: number
  mode: number
  mtimeMs: number
  isDirectory: boolean
  isFile: boolean
  isSymbolicLink: boolean
}

export interface SshDirEntry {
  filename: string
  size: number
  mode: number
  mtimeMs: number
  isDirectory: boolean
  isFile: boolean
  isSymbolicLink: boolean
}

export interface SshSftpSession {
  stat(remotePath: string): Promise<SshStatEntry>
  lstat(remotePath: string): Promise<SshStatEntry>
  realpath(remotePath: string): Promise<string>
  readdir(remotePath: string): Promise<SshDirEntry[]>
  readFile(remotePath: string, maxBytes: number): Promise<{ data: Buffer; truncated: boolean }>
  writeFile(remotePath: string, data: Buffer, mode?: number): Promise<void>
  rename(oldPath: string, newPath: string): Promise<void>
  unlink(remotePath: string): Promise<void>
  mkdir(remotePath: string, mode?: number): Promise<void>
  chmod?(remotePath: string, mode: number): Promise<void>
}

export interface SshSession {
  readonly id: string
  readonly targetKey: string
  isAlive(): boolean
  exec(command: string, options?: SshExecOptions): Promise<SshExecResult>
  getSftp(): Promise<SshSftpSession>
  onClose(listener: () => void): void
  close(): Promise<void>
}

export interface SshTransportDriver {
  readonly name: string
  connect(target: SshWorkspaceTarget, targetKey: string): Promise<SshSession>
}

// Structural `ssh2`-compatible client/channel/sftp interfaces (zero mandatory npm dependency).
export interface Ssh2ChannelLike {
  on(event: 'data', listener: (chunk: Buffer | string) => void): this
  on(event: 'close', listener: (code: number | null, signal?: string) => void): this
  on(event: 'error', listener: (err: Error) => void): this
  stderr: {
    on(event: 'data', listener: (chunk: Buffer | string) => void): unknown
  }
  close?(): void
  destroy?(): void
  signal?(sigName: string): void
}

export interface Ssh2StatsLike {
  size: number
  mode: number
  mtime: number
  isDirectory(): boolean
  isFile(): boolean
  isSymbolicLink(): boolean
}

export interface Ssh2DirItemLike {
  filename: string
  attrs: Ssh2StatsLike
}

export interface Ssh2ReadStreamLike {
  on(event: 'data', listener: (chunk: Buffer | string) => void): this
  on(event: 'end', listener: () => void): this
  on(event: 'error', listener: (err: Error) => void): this
  destroy?(): void
}

export interface Ssh2SftpLike {
  stat(path: string, cb: (err: Error | null | undefined, stats?: Ssh2StatsLike) => void): void
  lstat?(path: string, cb: (err: Error | null | undefined, stats?: Ssh2StatsLike) => void): void
  realpath?(path: string, cb: (err: Error | null | undefined, absPath?: string) => void): void
  createReadStream?(path: string, options?: { start?: number; end?: number }): Ssh2ReadStreamLike
  readdir(path: string, cb: (err: Error | null | undefined, list?: Ssh2DirItemLike[]) => void): void
  readFile(path: string, cb: (err: Error | null | undefined, data?: Buffer) => void): void
  writeFile(
    path: string,
    data: Buffer,
    options: { mode?: number } | ((err?: Error | null) => void),
    cb?: (err?: Error | null) => void,
  ): void
  rename(oldPath: string, newPath: string, cb: (err?: Error | null) => void): void
  ext_openssh_rename?(oldPath: string, newPath: string, cb: (err?: Error | null) => void): void
  unlink(path: string, cb: (err?: Error | null) => void): void
  mkdir(
    path: string,
    attrs: { mode?: number } | ((err?: Error | null) => void),
    cb?: (err?: Error | null) => void,
  ): void
  chmod?(path: string, mode: number, cb: (err?: Error | null) => void): void
  end?(): void
}

export interface Ssh2ConnectConfigLike {
  host: string
  port: number
  username: string
  privateKey?: string | Buffer
  passphrase?: string
  agent?: string
  readyTimeout?: number
  keepaliveInterval?: number
  keepaliveCountMax?: number
  hostVerifier?: (key: Buffer | string) => boolean
}

export interface Ssh2ClientLike {
  on(event: 'ready', listener: () => void): this
  on(event: 'error', listener: (err: Error) => void): this
  on(event: 'close', listener: () => void): this
  on(event: 'end', listener: () => void): this
  connect(config: Ssh2ConnectConfigLike): void
  exec(
    command: string,
    cb: (err: Error | null | undefined, stream?: Ssh2ChannelLike) => void,
  ): void
  sftp(cb: (err: Error | null | undefined, sftp?: Ssh2SftpLike) => void): void
  end(): void
  destroy?(): void
}

export type SshWorkspaceErrorCode =
  | 'invalid_target'
  | 'invalid_path'
  | 'host_key_unverified'
  | 'host_key_mismatch'
  | 'host_key_revoked'
  | 'policy_read_only'
  | 'policy_denied'
  | 'approval_required'
  | 'approval_rejected'
  | 'conflict_sha256_mismatch'
  | 'target_not_found'
  | 'target_ambiguous'
  | 'file_too_large'
  | 'connection_failed'
  | 'connection_closed'
  | 'pool_exhausted'
  | 'sftp_error'
  | 'exec_error'

export class SshWorkspaceError extends Error {
  readonly code: SshWorkspaceErrorCode
  readonly details?: Record<string, unknown>

  constructor(code: SshWorkspaceErrorCode, message: string, details?: Record<string, unknown>) {
    super(message)
    this.name = 'SshWorkspaceError'
    this.code = code
    this.details = details
  }
}

export class SshHostKeyError extends SshWorkspaceError {
  constructor(
    code: 'host_key_unverified' | 'host_key_mismatch' | 'host_key_revoked',
    message: string,
    details?: Record<string, unknown>,
  ) {
    super(code, message, details)
    this.name = 'SshHostKeyError'
  }
}

export class SshPolicyDeniedError extends SshWorkspaceError {
  readonly classification: SshActionClassification

  constructor(
    code: 'policy_read_only' | 'policy_denied' | 'approval_required' | 'approval_rejected',
    message: string,
    classification: SshActionClassification,
  ) {
    super(code, message, {
      action: classification.action,
      tier: classification.tier,
      riskLevel: classification.riskLevel,
      reason: classification.reason,
      previewSummary: classification.previewSummary,
    })
    this.name = 'SshPolicyDeniedError'
    this.classification = classification
  }
}

export class SshConflictError extends SshWorkspaceError {
  readonly expectedSha256: string | null
  readonly actualSha256: string | null

  constructor(message: string, expectedSha256: string | null, actualSha256: string | null) {
    super('conflict_sha256_mismatch', message, { expectedSha256, actualSha256 })
    this.name = 'SshConflictError'
    this.expectedSha256 = expectedSha256
    this.actualSha256 = actualSha256
  }
}
