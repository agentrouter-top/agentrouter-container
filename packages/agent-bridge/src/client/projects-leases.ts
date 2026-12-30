// Catalog, profile, project lifecycle, worker/executor heartbeats, worker leases, and handoff ops.
import {
  AcquireWorkerLeaseResponseSchema,
  BridgeAgentProfileResponseSchema,
  BridgeCatalogResponseSchema,
  BridgeExecutorHeartbeatResponseSchema,
  ClaimProjectResponseSchema,
  GetProjectResponseSchema,
  HandoffContextResponseSchema,
  HeartbeatResponseSchema,
  ListProjectsResponseSchema,
  ReleaseProjectResponseSchema,
  ReleaseWorkerLeaseResponseSchema,
  UpdateHandoffSummaryResponseSchema,
  WatchWorkerHeartbeatResponseSchema,
  type AcquireWorkerLeaseRequest,
  type AcquireWorkerLeaseResponse,
  type BridgeAgentProfileResponse,
  type BridgeCatalogResponse,
  type BridgeExecutorHeartbeatRequest,
  type BridgeExecutorHeartbeatResponse,
  type ClaimProjectResponse,
  type GetProjectResponse,
  type HandoffContextResponse,
  type HeartbeatResponse,
  type ListProjectsQuery,
  type ListProjectsResponse,
  type ReleaseProjectResponse,
  type ReleaseWorkerLeaseRequest,
  type ReleaseWorkerLeaseResponse,
  type UpdateHandoffSummaryRequest,
  type UpdateHandoffSummaryResponse,
  type WatchWorkerHeartbeatRequest,
  type WatchWorkerHeartbeatResponse,
} from '@agentrouter-top/container-protocol'
import type { BridgeClientTransport } from './transport.ts'
import {
  BridgeHttpError,
  type ClaimProjectExtra,
  type HeartbeatExtra,
  type ReleaseProjectOptions,
} from './types.ts'

function resolveWorkerLoadFields(transport: BridgeClientTransport, extra?: ClaimProjectExtra) {
  const load = transport.getExecutorLoadSnapshot()
  return {
    workerId:
      extra?.workerId?.trim() ||
      extra?.executorId?.trim() ||
      load?.workerId?.trim() ||
      load?.executorId?.trim() ||
      transport.getConfiguredExecutorId(),
    activeRuns: extra?.activeRuns ?? load?.activeRuns,
    maxConcurrent: extra?.maxConcurrent ?? load?.maxConcurrent,
    quotaHeadroomPct: extra?.quotaHeadroomPct ?? load?.quotaHeadroomPct,
    draining: extra?.draining ?? load?.draining,
    cooldownUntil: extra?.cooldownUntil !== undefined ? extra.cooldownUntil : load?.cooldownUntil,
  }
}

export async function getCatalog(transport: BridgeClientTransport): Promise<BridgeCatalogResponse> {
  return transport.requestJson('GET', '/api/bridge/v1/catalog', BridgeCatalogResponseSchema)
}

export async function getAgentProfile(
  transport: BridgeClientTransport,
): Promise<BridgeAgentProfileResponse | null> {
  try {
    return await transport.requestJson(
      'GET',
      '/api/bridge/v1/agent-profile',
      BridgeAgentProfileResponseSchema,
    )
  } catch (err) {
    if (err instanceof BridgeHttpError && err.status === 404) {
      return null
    }
    throw err
  }
}

export async function listProjects(
  transport: BridgeClientTransport,
  query: Partial<ListProjectsQuery> = {},
): Promise<ListProjectsResponse> {
  const params = new URLSearchParams()
  if (query.status && query.status.length > 0) {
    params.set('status', query.status.join(','))
  }
  if (query.kind && query.kind.length > 0) {
    params.set('kind', query.kind.join(','))
  }
  if (query.hasPendingWork !== undefined) {
    params.set('hasPendingWork', query.hasPendingWork ? '1' : '0')
  }
  if (query.limit !== undefined) {
    params.set('limit', String(query.limit))
  }
  const qs = params.toString()
  return transport.requestJson(
    'GET',
    `/api/bridge/v1/projects${qs ? `?${qs}` : ''}`,
    ListProjectsResponseSchema,
  )
}

export async function getProject(
  transport: BridgeClientTransport,
  projectId: string,
): Promise<GetProjectResponse | null> {
  try {
    return await transport.requestJson(
      'GET',
      `/api/bridge/v1/projects/${encodeURIComponent(projectId)}`,
      GetProjectResponseSchema,
    )
  } catch (err) {
    if (err instanceof BridgeHttpError && err.status === 404) {
      return null
    }
    throw err
  }
}

export async function claimProject(
  transport: BridgeClientTransport,
  projectId: string,
  leaseTtlSeconds = 300,
  extra?: ClaimProjectExtra,
): Promise<ClaimProjectResponse> {
  const { workerId, activeRuns, maxConcurrent, quotaHeadroomPct, draining, cooldownUntil } =
    resolveWorkerLoadFields(transport, extra)
  const res = await transport.requestJson(
    'POST',
    `/api/bridge/v1/projects/${encodeURIComponent(projectId)}/claim`,
    ClaimProjectResponseSchema,
    {
      agentId: transport.agentId,
      leaseTtlSeconds,
      ...(workerId ? { executorId: workerId, workerId } : {}),
      ...(activeRuns !== undefined ? { activeRuns } : {}),
      ...(maxConcurrent !== undefined ? { maxConcurrent } : {}),
      ...(quotaHeadroomPct !== undefined ? { quotaHeadroomPct } : {}),
      ...(draining !== undefined ? { draining } : {}),
      ...(cooldownUntil !== undefined ? { cooldownUntil } : {}),
    },
  )
  if (res.leaseEpoch !== undefined) {
    transport.setProjectLeaseEpoch(projectId, res.leaseEpoch)
  }
  return res
}

export async function heartbeat(
  transport: BridgeClientTransport,
  projectId: string,
  leaseTtlSeconds = 300,
  extra?: HeartbeatExtra,
): Promise<HeartbeatResponse> {
  const { workerId, activeRuns, maxConcurrent, quotaHeadroomPct, draining, cooldownUntil } =
    resolveWorkerLoadFields(transport, extra)
  const leaseEpoch = extra?.leaseEpoch ?? transport.getProjectLeaseEpoch(projectId)
  const res = await transport.requestJson(
    'POST',
    `/api/bridge/v1/projects/${encodeURIComponent(projectId)}/heartbeat`,
    HeartbeatResponseSchema,
    {
      agentId: transport.agentId,
      leaseTtlSeconds,
      ...(workerId ? { executorId: workerId, workerId } : {}),
      ...(leaseEpoch !== undefined ? { leaseEpoch } : {}),
      ...(activeRuns !== undefined ? { activeRuns } : {}),
      ...(maxConcurrent !== undefined ? { maxConcurrent } : {}),
      ...(quotaHeadroomPct !== undefined ? { quotaHeadroomPct } : {}),
      ...(draining !== undefined ? { draining } : {}),
      ...(cooldownUntil !== undefined ? { cooldownUntil } : {}),
    },
    undefined,
    leaseEpoch !== undefined ? { 'X-Lease-Epoch': String(leaseEpoch) } : undefined,
  )
  if (res.leaseEpoch !== undefined) {
    transport.setProjectLeaseEpoch(projectId, res.leaseEpoch)
  }
  return res
}

export async function releaseProject(
  transport: BridgeClientTransport,
  projectId: string,
  reason?: string,
  options?: ReleaseProjectOptions,
): Promise<ReleaseProjectResponse> {
  const load = transport.getExecutorLoadSnapshot()
  const workerId =
    options?.workerId?.trim() ||
    options?.executorId?.trim() ||
    load?.workerId?.trim() ||
    load?.executorId?.trim() ||
    transport.getConfiguredExecutorId()
  const leaseEpoch = options?.leaseEpoch ?? transport.getProjectLeaseEpoch(projectId)
  const body: Record<string, unknown> = { agentId: transport.agentId }
  if (workerId) {
    body.executorId = workerId
    body.workerId = workerId
  }
  if (leaseEpoch !== undefined) body.leaseEpoch = leaseEpoch
  if (options?.handoverTargetWorkerId) body.handoverTargetWorkerId = options.handoverTargetWorkerId
  if (reason !== undefined) body.reason = reason
  if (options?.clearAffinity !== undefined) body.clearAffinity = options.clearAffinity
  if (options?.silent !== undefined) body.silent = options.silent
  try {
    return await transport.requestJson(
      'POST',
      `/api/bridge/v1/projects/${encodeURIComponent(projectId)}/release`,
      ReleaseProjectResponseSchema,
      body,
      undefined,
      leaseEpoch !== undefined ? { 'X-Lease-Epoch': String(leaseEpoch) } : undefined,
    )
  } finally {
    transport.clearProjectLeaseEpoch(projectId)
  }
}

export async function sendExecutorHeartbeat(
  transport: BridgeClientTransport,
  input: BridgeExecutorHeartbeatRequest,
): Promise<BridgeExecutorHeartbeatResponse | null> {
  try {
    const payload: BridgeExecutorHeartbeatRequest = {
      ...input,
      pid: input.pid ?? process.pid,
      bridgeVersion: input.bridgeVersion ?? '0.1.0',
    }
    return await transport.requestJson(
      'POST',
      '/api/bridge/v1/executors/heartbeat',
      BridgeExecutorHeartbeatResponseSchema,
      payload,
    )
  } catch (err) {
    if (err instanceof BridgeHttpError && err.status === 404) {
      return null
    }
    throw err
  }
}

export async function sendWorkerHeartbeat(
  transport: BridgeClientTransport,
  input: WatchWorkerHeartbeatRequest,
  fallbackExecutorHeartbeat: (
    payload: BridgeExecutorHeartbeatRequest,
  ) => Promise<BridgeExecutorHeartbeatResponse | null> = (payload) =>
    sendExecutorHeartbeat(transport, payload),
): Promise<WatchWorkerHeartbeatResponse | null> {
  try {
    const payload: WatchWorkerHeartbeatRequest = {
      ...input,
      agentId: input.agentId ?? transport.agentId,
      pid: input.pid ?? process.pid,
      bridgeVersion: input.bridgeVersion ?? '0.1.0',
    }
    return await transport.requestJson(
      'POST',
      '/api/bridge/v1/workers/heartbeat',
      WatchWorkerHeartbeatResponseSchema,
      payload,
    )
  } catch (err) {
    if (err instanceof BridgeHttpError && err.status === 404) {
      // Backwards-compatible fallback for older servers without `/workers/heartbeat`
      await fallbackExecutorHeartbeat({
        executorId: input.workerId,
        activeRuns: input.activeRuns ?? input.activeProjects ?? 0,
        maxConcurrent: input.maxConcurrent ?? input.maxConcurrency ?? 3,
        status:
          input.status === 'offline'
            ? 'offline'
            : input.status === 'draining' || input.status === 'cooldown' || input.draining
              ? 'draining'
              : 'online',
        pid: input.pid ?? process.pid,
        runner: input.runner,
        bridgeVersion: input.bridgeVersion ?? '0.1.0',
      }).catch(() => null)
      return null
    }
    throw err
  }
}

export async function acquireWorkerLease(
  transport: BridgeClientTransport,
  projectId: string,
  input: AcquireWorkerLeaseRequest,
): Promise<AcquireWorkerLeaseResponse> {
  try {
    return await transport.requestJson(
      'POST',
      `/api/bridge/v1/projects/${encodeURIComponent(projectId)}/worker-leases/acquire`,
      AcquireWorkerLeaseResponseSchema,
      input,
    )
  } catch (err) {
    // Zero-downtime rolling-upgrade fallback ONLY on HTTP 404 from older servers
    if (err instanceof BridgeHttpError && err.status === 404) {
      return {
        admitted: true,
        lane: input.lane ?? 'worker',
        reservedCredits: 0,
        reservedTokens: 0,
        workerQuotaState: 'available',
        reason: 'legacy_server_fallback',
        legacyFallback: true,
      }
    }
    throw err
  }
}

export async function releaseWorkerLease(
  transport: BridgeClientTransport,
  projectId: string,
  dispatchId: string,
  input?: ReleaseWorkerLeaseRequest,
): Promise<ReleaseWorkerLeaseResponse> {
  try {
    return await transport.requestJson(
      'POST',
      `/api/bridge/v1/projects/${encodeURIComponent(projectId)}/worker-leases/${encodeURIComponent(dispatchId)}/release`,
      ReleaseWorkerLeaseResponseSchema,
      input ?? {},
    )
  } catch (err) {
    if (err instanceof BridgeHttpError && err.status === 404) {
      return { released: false, projectId, dispatchId }
    }
    throw err
  }
}

export async function getHandoffContext(
  transport: BridgeClientTransport,
  projectId: string,
): Promise<HandoffContextResponse | null> {
  try {
    return await transport.requestJson(
      'GET',
      `/api/bridge/v1/projects/${encodeURIComponent(projectId)}/handoff-context`,
      HandoffContextResponseSchema,
    )
  } catch (err) {
    if (err instanceof BridgeHttpError && err.status === 404) {
      return null
    }
    throw err
  }
}

export async function updateHandoffSummary(
  transport: BridgeClientTransport,
  projectId: string,
  input: UpdateHandoffSummaryRequest,
): Promise<UpdateHandoffSummaryResponse | null> {
  try {
    return await transport.requestJson(
      'POST',
      `/api/bridge/v1/projects/${encodeURIComponent(projectId)}/handoff-summary`,
      UpdateHandoffSummaryResponseSchema,
      input,
    )
  } catch (err) {
    if (err instanceof BridgeHttpError && err.status === 404) {
      return null
    }
    throw err
  }
}
