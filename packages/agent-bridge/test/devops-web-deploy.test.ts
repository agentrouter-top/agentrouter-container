import http from 'node:http'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { GetEventsResponse, PostEventResponse, ProjectEvent } from '@agentrouter-top/container-protocol'
import {
  AgentDeployApiError,
  assertSafeAgentDeployBaseUrl,
  runContainerWebDeploy,
  type ResolvedDevopsTarget,
  type WebDeployBridgeClient,
} from '../src/index.ts'

const FAKE_CALL_KEY = 'sk-agentdeploy-secret-callkey-99999'
const FAKE_REG_PASS = 'ghcr_secret_registry_pass_88888'

function approvedEvents(cardId: string): ProjectEvent[] {
  return [
    {
      id: 'evt_1',
      seq: 1,
      projectId: 'prj_wd_1',
      createdAt: '2026-12-29T10:00:00.000Z',
      actor: { role: 'agent', id: 'agent_1', name: 'ops' },
      payload: {
        kind: 'card',
        cardId,
        status: 'responded',
        card: {
          type: 'approval_gate',
          title: '生产发布审批',
          summary: '允许发布到生产环境',
          riskLevel: 'high',
          approvalStatus: 'pending',
        },
      },
    } as unknown as ProjectEvent,
    {
      id: 'evt_2',
      seq: 2,
      projectId: 'prj_wd_1',
      createdAt: '2026-12-29T10:01:00.000Z',
      actor: { role: 'customer', id: 'usr_owner', name: 'Owner' },
      payload: { kind: 'card_response',
        cardType: 'approval_gate', cardId, action: 'approve', comment: '批准' },
    } as unknown as ProjectEvent,
  ]
}

describe('Phase 2 DevOps MCP Tools: container_web_deploy (exact agentdeploy API)', () => {
  let mockServer: http.Server
  let mockBaseUrl = ''
  const putDeployBodies: Array<{ reqId: string; auth: string; body: Record<string, unknown> }> = []
  let simulateConflict = false

  beforeAll(async () => {
    mockServer = http.createServer((req, res) => {
      const chunks: Buffer[] = []
      req.on('data', (c) => chunks.push(Buffer.from(c)))
      req.on('end', () => {
        const rawBody = Buffer.concat(chunks).toString('utf8')
        const url = req.url ?? ''
        const auth = String(req.headers.authorization ?? '')

        if (req.method === 'GET' && url === '/v1/providers/agentdeploy/availability') {
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ items: [{ item: 'app-512m-30d', available: true, reason: null }] }))
          return
        }
        if (req.method === 'GET' && url === '/v1/providers/agentdeploy/apps/ad-demo123') {
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(
            JSON.stringify({
              id: 'ad-demo123',
              state: 'running',
              address: 'https://ad-demo123.apps.agentrouter.page',
              deployment: { id: 'dep_001', state: 'finished', reason: null },
              container: 'running:ready',
            }),
          )
          return
        }
        if (req.method === 'GET' && url.startsWith('/v1/providers/agentdeploy/apps/ad-demo123/deployments')) {
          res.writeHead(200, { 'content-type': 'application/json' })
          res.end(
            JSON.stringify({
              deployments: [{ id: 'dep_001', at: '2026-12-29T09:00:00Z', image: 'ghcr.io/ar/web:v1', state: 'finished' }],
              next: null,
            }),
          )
          return
        }
        if (req.method === 'GET' && url.startsWith('/v1/providers/agentdeploy/apps/ad-demo123/logs')) {
          res.writeHead(200, { 'content-type': 'text/plain' })
          res.end(`server started\nAuthorization: Bearer ${FAKE_CALL_KEY}\nDATABASE_URL=postgres://u:supersecret@db/app\n`)
          return
        }
        if (req.method === 'PUT' && url === '/v1/providers/agentdeploy/apps/ad-demo123/deployment') {
          const parsed = JSON.parse(rawBody || '{}') as Record<string, unknown>
          const reqId = String(req.headers['agentrouter-request-id'] ?? '')
          putDeployBodies.push({ reqId, auth, body: parsed })
          if (simulateConflict) {
            res.writeHead(409, { 'content-type': 'application/json', 'agentrouter-request-id': reqId })
            res.end(
              JSON.stringify({
                error: 'APP_DEPLOYMENT_CHANGED',
                error_description: 'expectedDeployment did not match current dep_002',
                retryable: false,
                next: 'Read GET /apps/ad-demo123 before retrying.',
              }),
            )
            return
          }
          res.writeHead(200, {
            'content-type': 'application/json',
            'agentrouter-request-id': reqId,
            'agentrouter-answered-by': 'provider',
          })
          res.end(
            JSON.stringify({
              id: 'ad-demo123',
              state: 'running',
              address: 'https://ad-demo123.apps.agentrouter.page',
              image: parsed.image,
              port: parsed.port,
              deployment: { id: 'dep_002', state: 'in_progress', reason: 'pulling image' },
            }),
          )
          return
        }
        res.writeHead(404)
        res.end()
      })
    })
    await new Promise<void>((resolve) => mockServer.listen(0, '127.0.0.1', () => resolve()))
    const addr = mockServer.address() as { port: number }
    mockBaseUrl = `http://127.0.0.1:${addr.port}`
  })

  afterAll(async () => {
    await new Promise<void>((resolve) => mockServer.close(() => resolve()))
  })

  it('speaks exact agentdeploy API, redacts logs, updates webPreviews on preview, and gates production on approval + rollbackImage', async () => {
    expect(() => assertSafeAgentDeployBaseUrl('http://127.0.0.1:8080/v1/providers/agentdeploy')).toThrow(/https/i)
    expect(() => assertSafeAgentDeployBaseUrl('https://169.254.169.254/v1/providers/agentdeploy')).toThrow(/private/i)

    let writtenOpsDecision = ''
    const postedEvents: Array<Record<string, unknown>> = []
    let scope: 'preview' | 'staging' | 'production' = 'preview'

    const resolveTarget = async (): Promise<ResolvedDevopsTarget<'agentdeploy_app'>> => ({
      id: 'tgt_ad_1',
      projectId: 'prj_wd_1',
      kind: 'agentdeploy_app',
      label: 'AgentRouter Apps 预览',
      config: {
        providerBaseUrl: `${mockBaseUrl}/v1/providers/agentdeploy`,
        appId: 'ad-demo123',
        previewUrl: 'https://ad-demo123.apps.agentrouter.page',
        port: 3000,
        healthPath: '/healthz',
        environmentScope: scope,
        registryAddress: 'GHCR.IO',
      },
      hasSecret: true,
      secretHint: 'sk-***9999',
      secret: { apiKey: FAKE_CALL_KEY, registryUsername: 'ci-bot', registryPassword: FAKE_REG_PASS },
    })

    const client: WebDeployBridgeClient = {
      baseUrl: mockBaseUrl,
      token: 'ar_brg_tok',
      agentId: 'ops_1',
      getEvents: async (): Promise<GetEventsResponse> => ({
        projectId: 'prj_wd_1',
        events: approvedEvents('card_prod_ok'),
        lastSeq: 2,
        hasMore: false,
      }),
      getProjectSpaces: async () => ({
        projectFiles: [{ id: 'fil_ops', area: 'deliverables', path: 'ops-decision.json', filename: 'ops-decision.json' }],
      }),
      readSpaceFileText: async () => ({
        content: JSON.stringify({ recipeFamily: 'miniprogram_devops', summary: 'keep-me', webPreviews: [] }),
      }),
      writeSpaceFileText: async (_pid, input) => {
        writtenOpsDecision = input.content
        return { ok: true }
      },
      postEvent: async (_pid, input): Promise<PostEventResponse> => {
        postedEvents.push(input.payload as unknown as Record<string, unknown>)
        return { event: { seq: postedEvents.length } } as PostEventResponse
      },
    }

    const hooks = { resolveTarget, allowLoopbackForTests: true }

    const avail = await runContainerWebDeploy(client, { projectId: 'prj_wd_1', action: 'availability' }, hooks)
    expect(avail.ok).toBe(true)
    const insp = await runContainerWebDeploy(client, { projectId: 'prj_wd_1', action: 'inspect' }, hooks)
    expect((insp.app as { id: string }).id).toBe('ad-demo123')
    const deps = await runContainerWebDeploy(client, { projectId: 'prj_wd_1', action: 'deployments', limit: 5 }, hooks)
    expect(deps.ok).toBe(true)
    const logs = await runContainerWebDeploy(client, { projectId: 'prj_wd_1', action: 'logs', lines: 50 }, hooks)
    expect(String(logs.logs)).toContain('server started')
    expect(String(logs.logs)).not.toContain(FAKE_CALL_KEY)
    expect(String(logs.logs)).not.toContain('supersecret')

    const depRes = await runContainerWebDeploy(
      client,
      {
        projectId: 'prj_wd_1',
        action: 'deploy',
        image: 'GHCR.IO/agentrouter-top/agentrouter-apps:pr-12',
        expectedDeployment: null,
        requestId: 'ar-deploy-preview-001',
        environment: { NODE_ENV: 'production', SECRET_DB_PW: 'super_secret_env_val_123' },
      },
      hooks,
    )
    expect(depRes.ok).toBe(true)
    expect(depRes.webPreviewUpdated).toBe(true)
    expect(putDeployBodies[0]?.reqId).toBe('ar-deploy-preview-001')
    expect(putDeployBodies[0]?.auth).toBe(`Bearer ${FAKE_CALL_KEY}`)
    expect(putDeployBodies[0]?.body).toMatchObject({
      image: 'ghcr.io/agentrouter-top/agentrouter-apps:pr-12',
      port: 3000,
      health: '/healthz',
      expectedDeployment: null,
      registry: { address: 'ghcr.io', username: 'ci-bot', password: FAKE_REG_PASS },
    })
    expect(JSON.stringify(depRes)).not.toContain(FAKE_CALL_KEY)
    expect(JSON.stringify(depRes)).not.toContain(FAKE_REG_PASS)
    expect(JSON.stringify(depRes)).not.toContain('super_secret_env_val_123')

    const parsedOps = JSON.parse(writtenOpsDecision) as { summary: string; webPreviews: Array<{ url: string; version: string }> }
    expect(parsedOps.summary).toBe('keep-me')
    expect(parsedOps.webPreviews[0]?.url).toBe('https://ad-demo123.apps.agentrouter.page/')
    expect(parsedOps.webPreviews[0]?.version).toBe('ghcr.io/agentrouter-top/agentrouter-apps:pr-12')

    simulateConflict = true
    await expect(
      runContainerWebDeploy(client, { projectId: 'prj_wd_1', action: 'deploy', image: 'nginx:1.27', expectedDeployment: 'dep_001' }, hooks),
    ).rejects.toMatchObject({ name: 'AgentDeployApiError', status: 409, code: 'APP_DEPLOYMENT_CHANGED' } satisfies Partial<AgentDeployApiError>)
    simulateConflict = false

    await expect(
      runContainerWebDeploy(client, { projectId: 'prj_wd_1', action: 'deploy', image: '127.0.0.1:5000/app:latest' }, hooks),
    ).rejects.toThrow(/localhost or private/i)

    scope = 'production'
    await expect(
      runContainerWebDeploy(client, { projectId: 'prj_wd_1', action: 'deploy', image: 'ghcr.io/ar/web:v2', approvalCardId: 'card_prod_ok' }, hooks),
    ).rejects.toThrow(/rollbackImage/i)
    await expect(
      runContainerWebDeploy(client, { projectId: 'prj_wd_1', action: 'deploy', image: 'ghcr.io/ar/web:v2', rollbackImage: 'ghcr.io/ar/web:v1' }, hooks),
    ).rejects.toThrow(/approval_gate/i)

    const prodRes = await runContainerWebDeploy(
      client,
      {
        projectId: 'prj_wd_1',
        action: 'deploy',
        image: 'ghcr.io/ar/web:v2',
        rollbackImage: 'ghcr.io/ar/web:v1',
        approvalCardId: 'card_prod_ok',
      },
      hooks,
    )
    expect(prodRes.ok).toBe(true)
    expect((prodRes.receipt as { approvalCardId: string; rollbackImage: string })).toMatchObject({
      approvalCardId: 'card_prod_ok',
      rollbackImage: 'ghcr.io/ar/web:v1',
    })
  })
})
