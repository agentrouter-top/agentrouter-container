// Thin `SshWorkspace` facade uniting all 6 natural remote workspace primitives.
import type { SshWorkspacePool } from './pool.ts'
import type {
  SshApprovalVerifier,
  SshExecResult,
  SshPolicyMode,
  SshWorkspaceTarget,
} from './types.ts'
import {
  runSshExec,
  runSshSearch,
  type SshSearchInput,
  type SshSearchMatch,
  type SshSearchResult,
  type SshWorkspaceExecInput,
} from './workspace-exec-ops.ts'
import {
  runSshListDir,
  runSshReadFile,
  type SshListDirEntry,
  type SshListDirInput,
  type SshListDirResult,
  type SshReadFileInput,
  type SshReadFileResult,
  type SshWorkspaceContext,
} from './workspace-read-ops.ts'
import {
  runSshEditFile,
  runSshWriteFile,
  type SshEditFileInput,
  type SshEditFileResult,
  type SshWriteFileInput,
  type SshWriteFileResult,
} from './workspace-write-ops.ts'

export type {
  SshEditFileInput,
  SshEditFileResult,
  SshListDirEntry,
  SshListDirInput,
  SshListDirResult,
  SshReadFileInput,
  SshReadFileResult,
  SshSearchInput,
  SshSearchMatch,
  SshSearchResult,
  SshWorkspaceExecInput,
  SshWriteFileInput,
  SshWriteFileResult,
}

export interface SshWorkspaceOptions {
  pool: SshWorkspacePool
  target: SshWorkspaceTarget
  policyMode?: SshPolicyMode
  approvalVerifier?: SshApprovalVerifier
  extraSecrets?: readonly string[]
}

export class SshWorkspace {
  private readonly ctx: SshWorkspaceContext

  constructor(options: SshWorkspaceOptions) {
    this.ctx = {
      pool: options.pool,
      target: options.target,
      policyMode: options.policyMode ?? 'approval_gated',
      approvalVerifier: options.approvalVerifier,
      extraSecrets: options.extraSecrets ?? [],
    }
  }

  readFile(input: SshReadFileInput): Promise<SshReadFileResult> {
    return runSshReadFile(this.ctx, input)
  }

  listDir(input?: SshListDirInput): Promise<SshListDirResult> {
    return runSshListDir(this.ctx, input)
  }

  search(input: SshSearchInput): Promise<SshSearchResult> {
    return runSshSearch(this.ctx, input)
  }

  editFile(input: SshEditFileInput): Promise<SshEditFileResult> {
    return runSshEditFile(this.ctx, input)
  }

  writeFile(input: SshWriteFileInput): Promise<SshWriteFileResult> {
    return runSshWriteFile(this.ctx, input)
  }

  exec(input: SshWorkspaceExecInput): Promise<SshExecResult> {
    return runSshExec(this.ctx, input)
  }
}
