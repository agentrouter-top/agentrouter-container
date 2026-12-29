// Public entrypoint for Universal `ssh-workspace` Phase 1 (Decoupled Agent Remote Execution Substrate).
export * from './types.ts'
export {
  assertWorkspaceRoot,
  buildCompactUnifiedDiff,
  buildSafeEnvPrefix,
  formatSshSha256Fingerprint,
  normalizeTargetKey,
  parseFingerprintToSha256Bytes,
  posixShellQuote,
  redactSshSecrets,
  resolveRemoteWorkspacePath,
  sha256Hex,
  verifyPresentedHostKey,
} from './host-key-and-safety.ts'
export {
  assertSshActionAllowed,
  classifyShellCommand,
  classifySshWorkspaceAction,
} from './policy.ts'
export {
  createSsh2TransportDriver,
  type Ssh2TransportOptions,
} from './ssh2-adapter.ts'
export {
  createOpenSshMuxTransportDriver,
  type OpenSshMuxDriverOptions,
} from './openssh-mux-adapter.ts'
export {
  SshWorkspacePool,
  type SshPoolStats,
  type SshWorkspacePoolOptions,
} from './pool.ts'
export {
  SshWorkspace,
  type SshEditFileInput,
  type SshEditFileResult,
  type SshListDirEntry,
  type SshListDirInput,
  type SshListDirResult,
  type SshReadFileInput,
  type SshReadFileResult,
  type SshSearchInput,
  type SshSearchMatch,
  type SshSearchResult,
  type SshWorkspaceExecInput,
  type SshWorkspaceOptions,
  type SshWriteFileInput,
  type SshWriteFileResult,
} from './workspace-ops.ts'
