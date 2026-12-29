// Thin ProjectsDomain repository facade delegating to cohesive, acyclic `./repo/*` submodules.
// Preserves 100% of public method signatures, advisory-lock ordering, and transactional invariants.

import type {
  Project,
  ProjectCollaborationMode,
  ProjectEvent,
  ProjectQuotaSummary,
  ProjectStatus,
  SandboxFile,
  WorkModeManifest,
} from '@agentrouter-top/container-protocol'
import { EntitlementsService } from '../billing/entitlements-service.ts'
import type { ProjectAccessContext, StoreDomainContext } from '../shared/types.ts'
import { claimProject } from './repo/claim-project.ts'
import { createProject } from './repo/create-and-seed.ts'
import { heartbeatProject, releaseProject } from './repo/heartbeat-release.ts'
import { archiveProject, unarchiveProject } from './repo/lifecycle.ts'
import {
  getProjectOrThrow,
  listProjectsBySubject,
  listProjectsForAccess,
  listProjectsForBridge,
  updateProjectCollaborationMode,
  updateProjectTitle,
  updateProjectWorkMode,
} from './repo/queries-and-mutations.ts'
import { computeSubjectProjectQuota } from './repo/quota-and-locks.ts'

export class ProjectsDomain {
  private readonly ctx: StoreDomainContext
  private readonly entitlementsService: EntitlementsService
  private readonly claimMutexes = new Map<string, Promise<void>>()

  constructor(ctx: StoreDomainContext) {
    this.ctx = ctx
    this.entitlementsService =
      ctx.entitlementsService ??
      new EntitlementsService({
        pool: ctx.pool,
        container: ctx.container,
        operatorSubjects: ctx.operatorSubjects,
        maxActiveProjectsPerAccount: ctx.maxActiveProjectsPerAccount,
      })
  }

  async listProjectsBySubject(subject: string): Promise<Project[]> {
    return listProjectsBySubject(this.ctx, subject)
  }

  async updateProjectTitle(
    projectId: string,
    expectedAccess: string | ProjectAccessContext,
    rawBody: unknown,
  ): Promise<{ project: Project }> {
    return updateProjectTitle(this.ctx, projectId, expectedAccess, rawBody)
  }

  async updateProjectCollaborationMode(
    projectId: string,
    expectedAccess: string | ProjectAccessContext,
    rawBody: unknown,
  ): Promise<{ project: Project; collaborationMode: ProjectCollaborationMode }> {
    return updateProjectCollaborationMode(this.ctx, projectId, expectedAccess, rawBody)
  }

  async updateProjectWorkMode(
    projectId: string,
    expectedAccess: string | ProjectAccessContext,
    rawBody: unknown,
  ): Promise<{
    project: Project
    activeWorkMode: string
    workMode: WorkModeManifest
    changed: boolean
    event: ProjectEvent | null
  }> {
    return updateProjectWorkMode(this.ctx, projectId, expectedAccess, rawBody)
  }

  async listProjectsForAccess(access: ProjectAccessContext): Promise<Project[]> {
    return listProjectsForAccess(this.ctx, access)
  }

  async getProjectQuotaForAccess(access: ProjectAccessContext): Promise<ProjectQuotaSummary> {
    return computeSubjectProjectQuota(
      this.ctx,
      this.entitlementsService,
      this.ctx.pool,
      access.subject,
      Boolean(access.isExplicitOperator),
    )
  }

  async archiveProject(
    projectId: string,
    expectedAccess: string | ProjectAccessContext,
  ): Promise<{ project: Project; projectQuota: ProjectQuotaSummary }> {
    return archiveProject(this.ctx, this.entitlementsService, projectId, expectedAccess)
  }

  async unarchiveProject(
    projectId: string,
    expectedAccess: string | ProjectAccessContext,
  ): Promise<{ project: Project; projectQuota: ProjectQuotaSummary }> {
    return unarchiveProject(this.ctx, this.entitlementsService, projectId, expectedAccess)
  }

  async listProjectsForBridge(statuses: ProjectStatus[] | null, limit = 50): Promise<Project[]> {
    return listProjectsForBridge(this.ctx, statuses, limit)
  }

  async getProjectOrThrow(
    projectId: string,
    expectedSubject?: string | ProjectAccessContext,
  ): Promise<Project> {
    return getProjectOrThrow(this.ctx, projectId, expectedSubject)
  }

  async createProject(
    subjectOrAccess: string | ProjectAccessContext,
    rawBody: unknown,
    displayName?: string | null,
  ): Promise<{
    project: Project
    starterFile: SandboxFile | null
    openingEvent: ProjectEvent | null
  }> {
    return createProject(this.ctx, this.entitlementsService, subjectOrAccess, rawBody, displayName)
  }

  async claimProject(projectId: string, rawBody: unknown): Promise<{
    project: Project
    leaseTtlSeconds: number
    leaseExpiresAt: string
    leaseEpoch: number
    workerId: string
  }> {
    return claimProject(this.ctx, this.claimMutexes, projectId, rawBody)
  }

  async heartbeatProject(projectId: string, rawBody: unknown): Promise<{
    projectId: string
    agentId: string
    leaseExpiresAt: string
    leaseEpoch: number
    workerId: string
  }> {
    return heartbeatProject(this.ctx, projectId, rawBody)
  }

  async releaseProject(projectId: string, rawBody: unknown): Promise<{
    project: Project
    releasedBy: string
    leaseEpoch: number
  }> {
    return releaseProject(this.ctx, projectId, rawBody)
  }
}
