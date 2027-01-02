// Cohesive Operator Control Plane v1 Facade composed by `ContainerStore` (`store.operator.*`).
import {
  OPERATOR_CONTROL_PLANE_SCHEMA_VERSION,
  type OperatorAuditListResponse,
  type OperatorFleetLiveResponse,
  type OperatorGrantCreditsResponse,
  type OperatorPatchProjectControlResponse,
  type OperatorPatchUserOverridesResponse,
  type OperatorProjectsListResponse,
  type OperatorUserPulseResponse,
  type OperatorUsersListResponse,
  type Project,
} from '@agentrouter-top/container-protocol'
import type { AiAccessGateService } from '../../access-gate.ts'
import type { OperatorPrincipal } from '../../auth.ts'
import type { RuntimeConfig } from '../../config.ts'
import type { EntitlementsService } from '../billing/entitlements-service.ts'
import type { StoreDomainContext } from '../shared/types.ts'
import {
  listOperatorAuditLogs,
  type OperatorAuditListQuery,
} from './operator-audit-repo.ts'
import {
  OperatorControlDomain,
  type OperatorEnvelopeContext,
} from './operator-control-repo.ts'
import {
  listOperatorProjects,
  listOperatorUsers,
  type OperatorProjectsDiscoveryQuery,
  type OperatorUsersDiscoveryQuery,
} from './operator-discovery-repo.ts'
import {
  OperatorFleetDomain,
  type FleetLiveQueryOptions,
} from './operator-fleet-repo.ts'
import { OperatorProjectControlDomain } from './operator-project-control-repo.ts'
import {
  OperatorPulseDomain,
  type UserPulseQueryOptions,
} from './operator-pulse-repo.ts'

export type {
  FleetLiveQueryOptions,
  OperatorAuditListQuery,
  OperatorEnvelopeContext,
  OperatorProjectsDiscoveryQuery,
  OperatorUsersDiscoveryQuery,
  UserPulseQueryOptions,
}

export class OperatorControlPlaneFacade {
  private readonly ctx: StoreDomainContext
  private readonly pulseDomain: OperatorPulseDomain
  private readonly fleetDomain: OperatorFleetDomain
  private readonly controlDomain: OperatorControlDomain
  private readonly projectControlDomain: OperatorProjectControlDomain

  constructor(ctx: StoreDomainContext, entitlementsService: EntitlementsService) {
    this.ctx = ctx
    this.pulseDomain = new OperatorPulseDomain(ctx, entitlementsService)
    this.fleetDomain = new OperatorFleetDomain(ctx)
    this.controlDomain = new OperatorControlDomain(ctx, entitlementsService)
    this.projectControlDomain = new OperatorProjectControlDomain(ctx)
  }

  getUserPulse(params: {
    subject: string
    config: RuntimeConfig
    accessGate: AiAccessGateService
    getProjectQuota: (
      subject: string,
      isGuest: boolean,
      isExplicitOperator: boolean,
    ) => Promise<OperatorUserPulseResponse['projectQuota']>
    query: UserPulseQueryOptions
  }): Promise<OperatorUserPulseResponse> {
    return this.pulseDomain.getUserPulse(params)
  }

  getFleetLive(params: {
    config: RuntimeConfig
    accessGate: AiAccessGateService
    buildHash: string
    draining: boolean
    uptimeSeconds: number
    activeSseConnections: number
    checkHealth: () => Promise<{ dbOk: boolean; storageOk: boolean }>
    query: FleetLiveQueryOptions
  }): Promise<OperatorFleetLiveResponse> {
    return this.fleetDomain.getFleetLive(params)
  }

  async listAuditLogs(
    envCtx: OperatorEnvelopeContext,
    query: OperatorAuditListQuery,
  ): Promise<OperatorAuditListResponse> {
    const result = await listOperatorAuditLogs(this.ctx.pool, query)
    return {
      schemaVersion: OPERATOR_CONTROL_PLANE_SCHEMA_VERSION,
      generatedAt: new Date().toISOString(),
      containerId: envCtx.containerId,
      appId: envCtx.appId,
      items: result.items,
      pagination: result.pagination,
    }
  }

  listUsers(
    envCtx: OperatorEnvelopeContext,
    query: OperatorUsersDiscoveryQuery = {},
  ): Promise<OperatorUsersListResponse> {
    return listOperatorUsers(this.ctx.pool, envCtx, query)
  }

  listProjects(
    envCtx: OperatorEnvelopeContext,
    query: OperatorProjectsDiscoveryQuery = {},
  ): Promise<OperatorProjectsListResponse> {
    return listOperatorProjects(this.ctx.pool, envCtx, query)
  }

  grantOrAdjustUserCredits(params: {
    principal: OperatorPrincipal
    subject: string
    rawBody: unknown
    envCtx: OperatorEnvelopeContext
  }): Promise<{ status: 200 | 201; body: OperatorGrantCreditsResponse }> {
    return this.controlDomain.grantOrAdjustUserCredits(params)
  }

  patchUserOverrides(params: {
    principal: OperatorPrincipal
    accessGate: AiAccessGateService
    subject: string
    rawBody: unknown
    envCtx: OperatorEnvelopeContext
  }): Promise<{ status: 200; body: OperatorPatchUserOverridesResponse }> {
    return this.controlDomain.patchUserOverrides(params)
  }

  controlProject(params: {
    principal: OperatorPrincipal
    accessGate: AiAccessGateService
    projectId: string
    rawBody: unknown
    envCtx: OperatorEnvelopeContext
  }): Promise<{ status: 200; body: OperatorPatchProjectControlResponse }> {
    return this.projectControlDomain.controlProject({
      actor: {
        actor: params.principal.actor,
        actorKind: params.principal.actorKind,
      },
      accessGate: params.accessGate,
      projectId: params.projectId,
      rawBody: params.rawBody,
      envCtx: params.envCtx,
    })
  }

  updateLegacyReleaseModeWithAudit(params: {
    projectId: string
    rawBody: unknown
    operatorSubject: string
    accessGate: AiAccessGateService
    envCtx: OperatorEnvelopeContext
  }): Promise<{ project: Project }> {
    return this.projectControlDomain.updateLegacyReleaseModeWithAudit(params)
  }
}
