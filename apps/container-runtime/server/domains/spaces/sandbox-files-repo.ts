import type {
  BridgeExternalRefFileDescriptor,
  BridgeSpaceOrganizeResponse,
  DirectoryIndex,
  Project,
  SandboxArea,
  SandboxFile,
  SandboxFileDescriptor,
  VaultItem,
  VaultProfile,
  WorkspaceTreeResponse,
} from '@agentrouter-top/container-protocol'
import type { ProjectAccessContext, StoreDomainContext } from '../shared/types.ts'
import type { UploadedSandboxFileResult } from './deliverable-versioning.ts'
import {
  instantCheckProjectFiles,
  InstantCheckFileItemSchema,
  InstantCheckFilesRequestSchema,
  type InstantCheckFileResult,
  type InstantCheckProjectFilesInput,
} from './sandbox-files/instant-check-ops.ts'
import {
  buildUnifiedWorkspaceTree,
  getSandboxManifest,
  type BuildUnifiedWorkspaceTreeInput,
} from './sandbox-files/manifest-and-tree.ts'
import { organizeProjectFiles } from './sandbox-files/organize-ops.ts'
import {
  completePresignedProjectUpload,
  type CompletePresignedProjectUploadInput,
} from './sandbox-files/presign-complete.ts'
import {
  createPresignedProjectUpload,
  type CreatePresignedProjectUploadInput,
  type PresignedProjectUploadResponse,
} from './sandbox-files/presign-create.ts'
import { createProjectStorageQuotaError } from './sandbox-files/quota-and-precheck.ts'
import {
  uploadProjectFile,
  uploadProjectFileStream,
  type UploadProjectFileInput,
  type UploadProjectFileStreamInput,
} from './sandbox-files/upload-ops.ts'
import {
  deleteProjectFile,
  getFileForDownload,
  listProjectFiles,
  saveWorkingDraftFile,
} from './sandbox-files/working-draft-ops.ts'

export {
  InstantCheckFileItemSchema,
  InstantCheckFilesRequestSchema,
  createProjectStorageQuotaError,
  type InstantCheckFileResult,
  type PresignedProjectUploadResponse,
}

export class SandboxFilesDomain {
  private readonly ctx: StoreDomainContext

  constructor(ctx: StoreDomainContext) {
    this.ctx = ctx
  }

  async uploadFile(input: UploadProjectFileInput): Promise<UploadedSandboxFileResult> {
    return uploadProjectFile(this.ctx, input)
  }

  async uploadFileStream(input: UploadProjectFileStreamInput): Promise<UploadedSandboxFileResult> {
    return uploadProjectFileStream(this.ctx, input)
  }

  async instantCheckProjectFiles(
    input: InstantCheckProjectFilesInput,
  ): Promise<{ results: InstantCheckFileResult[] }> {
    return instantCheckProjectFiles(this.ctx, input)
  }

  async listProjectFiles(
    projectId: string,
    expectedSubject?: string | ProjectAccessContext,
  ): Promise<SandboxFile[]> {
    return listProjectFiles(this.ctx, projectId, expectedSubject)
  }

  async getFileForDownload(
    projectId: string,
    fileId: string,
    expectedSubject?: string | ProjectAccessContext,
  ): Promise<{ meta: SandboxFile; bytes: Uint8Array }> {
    return getFileForDownload(this.ctx, projectId, fileId, expectedSubject)
  }

  async deleteProjectFile(
    projectId: string,
    fileId: string,
    expectedAccess: string | ProjectAccessContext,
  ): Promise<{ deleted: true; id: string; area: SandboxArea; filename: string }> {
    return deleteProjectFile(this.ctx, projectId, fileId, expectedAccess)
  }

  async saveWorkingDraftFile(
    projectId: string,
    fileId: string,
    expectedAccess: string | ProjectAccessContext,
    rawBody: unknown,
    maxFileBytes: number = this.ctx.container.bridgePolicy.maxFileBytes,
  ): Promise<{ file: SandboxFile; forkedFromArea: SandboxArea | null; unchanged?: boolean }> {
    return saveWorkingDraftFile(
      this.ctx,
      projectId,
      fileId,
      expectedAccess,
      rawBody,
      maxFileBytes,
    )
  }

  async getSandboxManifest(projectId: string): Promise<{
    project: Project
    files: SandboxFileDescriptor[]
    vault: { profile: VaultProfile; items: VaultItem[] } | null
    externalRefs?: BridgeExternalRefFileDescriptor[]
    directoryIndex?: DirectoryIndex
  }> {
    return getSandboxManifest(this.ctx, projectId)
  }

  async createPresignedProjectUpload(
    input: CreatePresignedProjectUploadInput,
  ): Promise<PresignedProjectUploadResponse> {
    return createPresignedProjectUpload(this.ctx, input)
  }

  async completePresignedProjectUpload(
    input: CompletePresignedProjectUploadInput,
  ): Promise<{ file: SandboxFile; deduplicated: boolean; unchanged?: boolean }> {
    return completePresignedProjectUpload(this.ctx, input)
  }

  async organizeProjectFiles(
    projectId: string,
    agentIdHeader: string | undefined,
    rawBody: unknown,
  ): Promise<BridgeSpaceOrganizeResponse> {
    return organizeProjectFiles(this.ctx, projectId, agentIdHeader, rawBody)
  }

  async buildUnifiedWorkspaceTree(
    input: BuildUnifiedWorkspaceTreeInput,
  ): Promise<WorkspaceTreeResponse> {
    return buildUnifiedWorkspaceTree(this.ctx, input)
  }
}
