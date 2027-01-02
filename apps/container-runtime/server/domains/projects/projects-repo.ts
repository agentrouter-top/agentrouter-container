// Thin ProjectsDomain repository facade delegating to cohesive, acyclic `./repo/*` submodules.
// Preserves 100% of public method signatures, advisory-lock ordering, and transactional invariants.

import type {
  Project,
  ProjectCollaborationMode,
  ProjectEvent,
  ProjectKind,
  ProjectQuotaSummary,
  ProjectStatus,
  SandboxFile,
} from '@agentrouter-top/container-protocol'
import { EntitlementsService } from '../billing/entitlements-service.ts'
import type { ProjectAccessContext, ProjectAccessRow, StoreDomainContext } from '../shared/types.ts'
import { getProjectAccessRowOrThrow } from './repo/access-row.ts'
import { claimProject } from './repo/claim-project.ts'
import { createProject } from './repo/create-and-seed.ts'
import { heartbeatProject, releaseProject } from './repo/heartbeat-release.ts'
import { archiveProject, unarchiveProject } from './repo/lifecycle.ts'
import { ensureMainAssistant, promoteProjectToSpace } from './repo/main-and-promote.ts'
import {
  getProjectOrThrow,
  listCustomerPendingDecisions,
  listProjectsBySubject,
  listProjectsForAccess,
  listProjectsForBridge,
  updateProjectCollaborationMode,
  updateProjectTitle,
  type ListProjectsForBridgeOptions,
  type PendingDecisionItem,
} from './repo/queries-and-mutations.ts'
import { computeSubjectProjectQuota } from './repo/quota-and-locks.ts'

export class ProjectsDomain {
  private readonly ctx: StoreDomainContext
  private readonly entitlementsService: EntitlementsService
  private readonly claimMutexes = new Map<string, Promise<void>>()
  private readonly mainAssistantMutexes = new Map<string, Promise<void>>()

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

  async listCustomerPendingDecisions(
    subject: string,
  ): Promise<{ count: number; items: PendingDecisionItem[] }> {
    return listCustomerPendingDecisions(this.ctx, subject)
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

  async listProjectsForAccess(
    access: ProjectAccessContext,
    options?: { kinds?: ProjectKind[] | null },
  ): Promise<Project[]> {
    return listProjectsForAccess(this.ctx, access, options)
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

  async listProjectsForBridge(
    statuses: ProjectStatus[] | null,
    limit = 50,
    options?: ListProjectsForBridgeOptions,
  ): Promise<Project[]> {
    return listProjectsForBridge(this.ctx, statuses, limit, options)
  }

  async ensureMainAssistant(
    subjectOrAccess: string | ProjectAccessContext,
    displayName?: string | null,
  ): Promise<{ project: Project; created: boolean }> {
    return ensureMainAssistant(this.ctx, this.mainAssistantMutexes, subjectOrAccess, displayName)
  }

  async promoteProjectToSpace(
    projectId: string,
    expectedAccess: string | ProjectAccessContext,
    rawBody?: unknown,
  ): Promise<{ project: Project; promoted: boolean; projectQuota: ProjectQuotaSummary }> {
    return promoteProjectToSpace(this.ctx, this.entitlementsService, projectId, expectedAccess, rawBody)
  }

  async getProjectOrThrow(
    projectId: string,
    expectedSubject?: string | ProjectAccessContext,
  ): Promise<Project> {
    return getProjectOrThrow(this.ctx, projectId, expectedSubject)
  }

  async getProjectAccessRowOrThrow(
    projectId: string,
    expectedSubject?: string | ProjectAccessContext,
  ): Promise<ProjectAccessRow> {
    return getProjectAccessRowOrThrow(this.ctx, projectId, expectedSubject)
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
