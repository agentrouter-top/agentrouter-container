// `container_web_deploy` MCP tool engine speaking the exact `agentrouter-store/modules/app/guide.md`
// `agentdeploy` HTTP API (`GET /availability`, `GET /apps/:id`, `GET /apps/:id/deployments`,
// `GET /apps/:id/logs`, `PUT /apps/:id/deployment` with `AgentRouter-Request-Id` & `expectedDeployment`).
import {
  verifyApprovalGateCard,
  type ApprovalEventsClient,
  type VerifyApprovalOptions,
} from '../miniprogram-ops/approval-guard.ts'
import { clampUtf8Bytes } from '../miniprogram-ops/safety-and-redaction.ts'
import {
  DevopsSafetyError,
  assertOrCreateAgentRouterRequestId,
  assertSafeAgentDeployBaseUrl,
  assertSafeContainerImageRef,
  assertSafeHealthPath,
  assertSafeRegistryAddress,
  assertSafeVolumePath,
  extractSensitiveEnvSecrets,
  redactDevopsSecrets,
} from './safety.ts'
import {
  collectSecretsForRedaction,
  resolveProjectDevopsTargetByKind,
  type DevopsTargetsClientTarget,
  type DevopsTargetsRequestOptions,
  type ResolvedDevopsTarget,
} from './targets-client.ts'
import {
  callAgentDeployApi,
  isSafeHttpsUrl,
  upsertOpsDecisionWebPreview,
  type WebDeploySpaceClient,
} from './web-deploy-client.ts'

export { AgentDeployApiError, type WebDeploySpaceClient } from './web-deploy-client.ts'

export const WEB_DEPLOY_ACTIONS = [
  'availability',
  'inspect',
  'deployments',
  'logs',
  'deploy',
] as const
export type ContainerWebDeployAction = (typeof WEB_DEPLOY_ACTIONS)[number]

export interface WebDeployRegistryInput {
  address: string
  username: string
  password: string
}

export interface ContainerWebDeployInput {
  projectId: string
  targetId?: string
  action: ContainerWebDeployAction
  limit?: number
  cursor?: string
  lines?: number
  image?: string
  port?: number
  health?: string
  command?: string[]
  args?: string[]
  environment?: Record<string, string>
  registry?: WebDeployRegistryInput | null
  useBoundRegistrySecret?: boolean
  volume?: { path: string } | null
  expectedDeployment?: string | null
  requestId?: string
  approvalCardId?: string
  rollbackImage?: string
  previewLabel?: string
  updateWebPreview?: boolean
  idempotencyKey?: string
}

export type WebDeployBridgeClient = DevopsTargetsClientTarget & ApprovalEventsClient & WebDeploySpaceClient

export interface WebDeployToolHooks {
  fetchImpl?: typeof fetch
  resolveTarget?: (
    projectId: string,
    targetId?: string,
  ) => Promise<ResolvedDevopsTarget<'agentdeploy_app'>>
  requestOptions?: DevopsTargetsRequestOptions
  approvalOptions?: VerifyApprovalOptions
  allowLoopbackForTests?: boolean
  now?: () => Date
}

export async function runContainerWebDeploy(
  client: WebDeployBridgeClient,
  input: ContainerWebDeployInput,
  hooks: WebDeployToolHooks = {},
): Promise<Record<string, unknown>> {
  const resolved = hooks.resolveTarget
    ? await hooks.resolveTarget(input.projectId, input.targetId)
    : await resolveProjectDevopsTargetByKind(
        client,
        input.projectId,
        'agentdeploy_app',
        input.targetId,
        hooks.requestOptions,
      )

  const cfg = resolved.config
  const sec = resolved.secret
  const baseUrl = assertSafeAgentDeployBaseUrl(cfg.providerBaseUrl, {
    allowLoopbackForTests: hooks.allowLoopbackForTests,
  })
  const apiKey = sec?.apiKey?.trim() ?? ''
  if (!apiKey) {
    throw new Error(
      `Bound agentdeploy target "${resolved.id}" (${resolved.label}) is missing its encrypted call key (\`sk-\`). Configure it in 「接入配置」.`,
    )
  }

  const extraSecrets = [
    ...collectSecretsForRedaction(sec),
    ...(input.registry?.password ? [input.registry.password] : []),
    ...extractSensitiveEnvSecrets(input.environment),
  ]
  const fetchFn = hooks.fetchImpl ?? globalThis.fetch
  const appId = cfg.appId.trim()
  if (!appId && input.action !== 'availability') {
    throw new Error(`Bound agentdeploy target "${resolved.id}" has empty appId.`)
  }

  const targetMeta = {
    id: resolved.id,
    label: resolved.label,
    appId,
    previewUrl: cfg.previewUrl,
    environmentScope: cfg.environmentScope,
  }

  if (input.action === 'availability') {
    const res = await callAgentDeployApi({
      fetchFn, baseUrl, apiKey, method: 'GET', endpointPath: '/availability', extraSecrets,
    })
    return { ok: true, action: 'availability', target: targetMeta, availability: res.data }
  }

  if (input.action === 'inspect') {
    const res = await callAgentDeployApi({
      fetchFn, baseUrl, apiKey, method: 'GET', endpointPath: `/apps/${encodeURIComponent(appId)}`, extraSecrets,
    })
    return { ok: true, action: 'inspect', target: targetMeta, app: res.data }
  }

  if (input.action === 'deployments') {
    const params = new URLSearchParams()
    const limit = Math.max(1, Math.min(Math.trunc(input.limit ?? 10), 100))
    params.set('limit', String(limit))
    if (input.cursor?.trim()) params.set('cursor', input.cursor.trim())
    const res = await callAgentDeployApi({
      fetchFn,
      baseUrl,
      apiKey,
      method: 'GET',
      endpointPath: `/apps/${encodeURIComponent(appId)}/deployments?${params.toString()}`,
      extraSecrets,
    })
    return { ok: true, action: 'deployments', target: targetMeta, history: res.data }
  }

  if (input.action === 'logs') {
    const lines = Math.max(1, Math.min(Math.trunc(input.lines ?? 200), 1000))
    const res = await callAgentDeployApi({
      fetchFn,
      baseUrl,
      apiKey,
      method: 'GET',
      endpointPath: `/apps/${encodeURIComponent(appId)}/logs?lines=${lines}`,
      expectText: true,
      extraSecrets,
    })
    const rawLogs =
      typeof res.data === 'object' && res.data !== null && typeof (res.data as { logs?: unknown }).logs === 'string'
        ? (res.data as { logs: string }).logs
        : res.text
    const bounded = clampUtf8Bytes(redactDevopsSecrets(rawLogs, extraSecrets), 64 * 1024)
    return {
      ok: true,
      action: 'logs',
      target: targetMeta,
      lines,
      truncated: bounded.truncated,
      logs: bounded.text,
    }
  }

  // --- action === 'deploy' ---
  if (!input.image?.trim()) {
    throw new DevopsSafetyError('invalid_image_ref', '`image` is required for action="deploy".')
  }
  const safeImage = assertSafeContainerImageRef(input.image, 'image')
  const port = input.port ?? cfg.port ?? 3000
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`Invalid container port: ${port}`)
  }

  const requiresApproval = cfg.environmentScope !== 'preview'
  let verifiedApproval: { approvalCardId: string; approvedBy: string; approvedAt: string } | null = null
  let safeRollbackImage: string | null = null
  if (requiresApproval) {
    if (!input.rollbackImage?.trim()) {
      throw new DevopsSafetyError(
        'rollback_image_required',
        `Deploying to "${cfg.environmentScope}" target "${resolved.label}" requires an explicit \`rollbackImage\` AND a verified \`approvalCardId\`.`,
      )
    }
    safeRollbackImage = assertSafeContainerImageRef(input.rollbackImage, 'rollbackImage')
    const approved = await verifyApprovalGateCard(client, input.projectId, input.approvalCardId, hooks.approvalOptions)
    verifiedApproval = {
      approvalCardId: approved.approvalCardId,
      approvedBy: approved.approvedBy,
      approvedAt: approved.approvedAt,
    }
  } else if (input.rollbackImage?.trim()) {
    safeRollbackImage = assertSafeContainerImageRef(input.rollbackImage, 'rollbackImage')
  }

  // Strict `PUT /apps/:id/deployment` payload per `guide.md` §2 (ZERO unknown fields).
  const deployBody: Record<string, unknown> = { image: safeImage, port }
  const rawHealth = input.health !== undefined ? input.health.trim() : cfg.healthPath?.trim()
  const healthPath = rawHealth ? assertSafeHealthPath(rawHealth) : undefined
  if (healthPath) deployBody.health = healthPath
  if (input.command && input.command.length > 0) deployBody.command = input.command
  if (input.args && input.args.length > 0) deployBody.args = input.args
  if (input.environment !== undefined) deployBody.environment = input.environment
  if (input.volume !== undefined && input.volume !== null) {
    deployBody.volume = { path: assertSafeVolumePath(input.volume.path) }
  }
  if (input.expectedDeployment !== undefined) deployBody.expectedDeployment = input.expectedDeployment

  let registryAddressUsed: string | null = null
  if (input.registry === null) {
    deployBody.registry = null
  } else if (input.registry) {
    const addr = assertSafeRegistryAddress(input.registry.address, 'registry.address')
    deployBody.registry = { address: addr, username: input.registry.username, password: input.registry.password }
    registryAddressUsed = addr
  } else if (input.useBoundRegistrySecret !== false && cfg.registryAddress && sec?.registryUsername && sec?.registryPassword) {
    const addr = assertSafeRegistryAddress(cfg.registryAddress, 'config.registryAddress')
    deployBody.registry = { address: addr, username: sec.registryUsername, password: sec.registryPassword }
    registryAddressUsed = addr
  }

  const reqId = assertOrCreateAgentRouterRequestId(input.requestId)
  const deployRes = await callAgentDeployApi({
    fetchFn,
    baseUrl,
    apiKey,
    method: 'PUT',
    endpointPath: `/apps/${encodeURIComponent(appId)}/deployment`,
    requestId: reqId,
    body: deployBody,
    extraSecrets,
  })

  const respRec = deployRes.data && typeof deployRes.data === 'object' ? (deployRes.data as Record<string, unknown>) : {}
  const deploymentObj =
    respRec.deployment && typeof respRec.deployment === 'object'
      ? (respRec.deployment as Record<string, unknown>)
      : {}
  const deploymentId = typeof deploymentObj.id === 'string' ? deploymentObj.id : null
  const deploymentState = typeof deploymentObj.state === 'string' ? deploymentObj.state : 'in_progress'
  const livePreviewUrl =
    isSafeHttpsUrl(typeof respRec.address === 'string' ? respRec.address : null) ??
    isSafeHttpsUrl(cfg.previewUrl)
  const nowIso = (hooks.now ?? (() => new Date()))().toISOString()

  let webPreviewUpdated = false
  if (input.updateWebPreview !== false && livePreviewUrl) {
    const previewStatus =
      deploymentState === 'failed'
        ? 'failed'
        : deploymentState === 'finished'
          ? cfg.environmentScope === 'production' ? 'live' : 'ready'
          : cfg.environmentScope === 'staging' ? 'staging' : 'preview'
    const up = await upsertOpsDecisionWebPreview(client, input.projectId, {
      label: input.previewLabel?.trim() || resolved.label || appId,
      url: livePreviewUrl,
      targetType: 'web',
      version: safeImage,
      status: previewStatus,
      updatedAt: nowIso,
      appId,
      environmentScope: cfg.environmentScope,
    })
    webPreviewUpdated = up.updated
  }

  const webDeployReceipt = {
    projectId: input.projectId,
    targetId: resolved.id,
    label: resolved.label,
    appId,
    environmentScope: cfg.environmentScope,
    image: safeImage,
    port,
    health: healthPath ?? null,
    deploymentId,
    deploymentState,
    requestId: deployRes.requestId ?? reqId,
    previewUrl: livePreviewUrl,
    registryAddress: registryAddressUsed,
    environmentKeys: input.environment ? Object.keys(input.environment) : [],
    ...(verifiedApproval ? { approvalCardId: verifiedApproval.approvalCardId, approvedBy: verifiedApproval.approvedBy } : {}),
    ...(safeRollbackImage ? { rollbackImage: safeRollbackImage } : {}),
    deployedAt: nowIso,
  }

  let eventSeq: number | null = null
  if (client.postEvent) {
    const bodyLines = [
      '### 网页部署底座（agentdeploy）发布回执',
      `- **目标实例**: \`${resolved.label}\` (\`${appId}\`, 环境: \`${cfg.environmentScope}\`)`,
      `- **镜像版本**: \`${safeImage}\`（端口 \`${port}\`，部署状态 \`${deploymentState}\`${deploymentId ? ` / ${deploymentId}` : ''}）`,
      ...(livePreviewUrl ? [`- **在线预览地址**: ${livePreviewUrl}`] : []),
      ...(verifiedApproval ? [`- **审批单**: \`${verifiedApproval.approvalCardId}\`（${verifiedApproval.approvedBy}）`] : []),
      ...(safeRollbackImage ? [`- **回滚镜像**: \`${safeRollbackImage}\``] : []),
    ]
    const posted = await client.postEvent(input.projectId, {
      ...(input.idempotencyKey ? { idempotencyKey: input.idempotencyKey } : {}),
      payload: {
        kind: 'text',
        body: bodyLines.join('\n'),
        format: 'markdown',
        attachments: [],
        meta: {
          webDeployReceipt,
          ...(livePreviewUrl
            ? {
                webPreview: {
                  label: input.previewLabel?.trim() || resolved.label || appId,
                  url: livePreviewUrl,
                  targetType: 'web',
                  version: safeImage,
                  status: deploymentState === 'finished' ? 'ready' : 'preview',
                  updatedAt: nowIso,
                },
              }
            : {}),
        },
      },
    })
    eventSeq = posted.event.seq
  }

  return {
    ok: deploymentState !== 'failed',
    action: 'deploy',
    target: targetMeta,
    receipt: webDeployReceipt,
    webPreviewUpdated,
    eventSeq,
    app: deployRes.data,
  }
}
