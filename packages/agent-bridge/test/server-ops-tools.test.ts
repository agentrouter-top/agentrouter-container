import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type {
  GetEventsResponse,
  PostAgentEventInput,
  PostEventResponse,
  ProjectEvent,
} from '@agentrouter-top/container-protocol'
import {
  ApprovalGuardError,
  redactOpsSecrets,
  type ExecFileFn,
  type MpBridgeClient,
  type TlsProbeFn,
} from '../src/miniprogram-ops/index.ts'
import { createMiniprogramOpsTools } from '../src/tools.ts'

const tempDirs: string[] = []
afterEach(async () => {
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true }).catch(() => {})
  }
})

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'ar-server-ops-test-'))
  tempDirs.push(dir)
  return dir
}

function makeApprovedTimeline(projectId: string, cardId: string): ProjectEvent[] {
  return [
    {
      seq: 10,
      id: 'evt_card_10',
      projectId,
      actor: { role: 'agent', id: 'agent_ops_1', name: 'ops-agent' },
      createdAt: '2026-12-29T10:00:00.000Z',
      payload: {
        kind: 'card',
        cardId,
        status: 'open',
        card: {
          type: 'approval_gate',
          title: '受控运维变更审批',
          summary: '重启服务并附回滚方案',
          scopeItems: [{ label: '重启 tourism-api.service', included: true }],
          requireCreditHold: false,
          approveLabel: '批准',
          reviseLabel: '修改',
          rejectLabel: '取消',
        },
      },
    },
    {
      seq: 11,
      id: 'evt_resp_11',
      projectId,
      actor: { role: 'customer', id: 'cust_zhang_1', name: '张老板' },
      createdAt: '2026-12-29T10:01:00.000Z',
      payload: {
        kind: 'card_response',
        cardId,
        cardType: 'approval_gate',
        action: 'approve',
        comment: '同意执行',
      },
    },
  ]
}

function createMockClient(events: ProjectEvent[] = []) {
  const posted: Array<{ projectId: string; input: PostAgentEventInput }> = []
  let nextSeq = 200
  const client: MpBridgeClient = {
    getEvents: vi.fn(async (projectId: string, opts?: { afterSeq?: number }): Promise<GetEventsResponse> => {
      const afterSeq = opts?.afterSeq ?? 0
      const filtered = events.filter((e) => e.seq > afterSeq)
      return {
        projectId,
        events: filtered,
        lastSeq: filtered.length > 0 ? filtered[filtered.length - 1]!.seq : afterSeq,
        hasMore: false,
      }
    }),
    uploadFile: vi.fn(async (_projectId, input) => ({
      file: { id: 'f1', filename: input.filename, path: input.path, bytes: input.data.byteLength },
    })),
    postEvent: vi.fn(async (projectId, input): Promise<PostEventResponse> => {
      posted.push({ projectId, input })
      const seq = ++nextSeq
      return {
        event: {
          seq,
          id: `evt_${seq}`,
          projectId,
          actor: { role: 'agent', id: 'agent_ops_1', name: 'ops-agent' },
          createdAt: '2026-12-29T10:10:00.000Z',
          payload: input.payload as ProjectEvent['payload'],
        },
        deduplicated: false,
      }
    }),
  }
  return { client, posted }
}

describe('Customer-Server Ops Tools (PR 2)', () => {
  it('container_ops_inspect rejects shell/flag injection, returns structured serverHealth, and emits meta.opsInspectSnapshot', async () => {
    const workDir = await makeTempDir()
    const { client, posted } = createMockClient()
    const execFn: ExecFileFn = vi.fn(async (_file, args) => {
      const cmd = args[args.length - 1] ?? ''
      if (cmd === 'uptime') return { exitCode: 0, stdout: '15:00:00 up 20 days, load average: 0.22, 0.18, 0.12', stderr: '' }
      if (cmd.startsWith('df -h')) return { exitCode: 0, stdout: 'Filesystem Size Used Avail Use% Mounted on\n/dev/vda1 100G 42G 58G 42% /', stderr: '' }
      if (cmd === 'free -m') return { exitCode: 0, stdout: '              total used free\nMem: 8192 3276 4916', stderr: '' }
      if (cmd.startsWith('docker ps')) return { exitCode: 0, stdout: 'tourism-api\tUp 4 days (healthy)\ttourism/api:1.2.0', stderr: '' }
      if (cmd.startsWith('systemctl show')) return { exitCode: 0, stdout: 'active\nrunning\n', stderr: '' }
      return { exitCode: 0, stdout: '', stderr: '' }
    })
    const fetchImpl = vi.fn(async () => new Response('ok', { status: 200 })) as unknown as typeof fetch
    const tlsProbeFn: TlsProbeFn = vi.fn(async (host, port) => ({
      host, port, ok: true, authorized: true,
      validTo: '2027-06-01T00:00:00.000Z', daysRemaining: 154,
      subjectCN: host, issuerCN: "Let's Encrypt",
    }))

    const inspectTool = createMiniprogramOpsTools(
      { client, workDir },
      { inspect: { execFileFn: execFn, fetchImpl, tlsProbeFn } },
    ).find((t) => t.name === 'container_ops_inspect')!

    for (const badArgs of [
      { host: '10.0.0.1; rm -rf /' },
      { host: '-oProxyCommand=id' },
      { host: 'app.example.com', user: 'root$(id)' },
      { host: 'app.example.com', checks: ['systemctl_status'], serviceUnits: ['nginx;whoami'] },
      { host: 'app.example.com', checks: ['http_health'], httpHealthUrls: ['https://user:pass@app.example.com/health'] },
    ]) {
      await expect(inspectTool.execute(badArgs)).rejects.toThrow()
    }

    const res = (await inspectTool.execute({
      projectId: 'prj_inspect_01',
      host: 'prod.tourism.example.com',
      user: 'deploy',
      checks: ['uptime', 'df_h', 'free_m', 'docker_ps', 'systemctl_status', 'http_health', 'tls_cert_expiry'],
      serviceUnits: ['nginx.service'],
      httpHealthUrls: ['https://prod.tourism.example.com/healthz'],
      postHealthEvent: true,
    })) as {
      ok: boolean
      serverHealth: {
        status: string
        metrics: { diskUsedPct?: number; memoryUsedPct?: number }
        docker: Array<{ name: string; healthy: boolean }>
        units: Array<{ unit: string; healthy: boolean }>
        http: Array<{ ok: boolean; statusCode: number }>
        tls: Array<{ ok: boolean; daysRemaining: number }>
      }
    }

    expect(res.ok).toBe(true)
    expect(res.serverHealth.status).toBe('healthy')
    expect(res.serverHealth.metrics.diskUsedPct).toBe(42)
    expect(res.serverHealth.metrics.memoryUsedPct).toBe(40)
    expect(res.serverHealth.docker[0]).toMatchObject({ name: 'tourism-api', healthy: true })
    expect(res.serverHealth.units[0]).toMatchObject({ unit: 'nginx.service', healthy: true })
    expect(res.serverHealth.http[0]).toMatchObject({ ok: true, statusCode: 200 })
    expect(res.serverHealth.tls[0]).toMatchObject({ ok: true, daysRemaining: 154 })
    expect(posted[0]!.input.payload).toMatchObject({
      kind: 'text',
      meta: { opsInspectSnapshot: expect.objectContaining({ host: 'prod.tourism.example.com', status: 'healthy' }) },
    })
  })

  it('container_ops_logs clamps tailLines<=500, blocks non-/var/log traversal, and scrubs secrets', async () => {
    const workDir = await makeTempDir()
    const { client } = createMockClient()
    let capturedCmd = ''
    const execFn: ExecFileFn = vi.fn(async (_file, args) => {
      capturedCmd = args[args.length - 1] ?? ''
      return {
        exitCode: 0,
        stdout: [
          '2026-12-29T10:00:00Z INFO Authorization: Bearer secret_jwt_token_999999',
          '2026-12-29T10:00:01Z ERROR db_url=postgres://admin:SuperPass123@10.0.0.5:5432/app',
          '2026-12-29T10:00:02Z WARN password=topsecretvalue ok',
        ].join('\n'),
        stderr: '',
      }
    })
    const logsTool = createMiniprogramOpsTools({ client, workDir }, { inspect: { execFileFn: execFn } }).find(
      (t) => t.name === 'container_ops_logs',
    )!

    await expect(logsTool.execute({ host: '10.0.0.8', source: 'file', filePath: '/etc/passwd' })).rejects.toThrow(/\/var\/log\//)
    await expect(logsTool.execute({ host: '10.0.0.8', source: 'file', filePath: '/var/log/../../etc/shadow' })).rejects.toThrow()

    const res = (await logsTool.execute({
      host: '10.0.0.8',
      source: 'file',
      filePath: '/var/log/nginx/error.log',
      tailLines: 9999,
      filter: 'error',
    })) as { ok: boolean; tailLines: number; text: string; redacted: boolean }

    expect(res.ok).toBe(true)
    expect(res.tailLines).toBe(500)
    expect(capturedCmd).toBe('tail -n 500 -- /var/log/nginx/error.log')
    expect(res.redacted).toBe(true)
    expect(res.text).toContain('postgres://admin:[REDACTED]@10.0.0.5:5432/app')
    expect(res.text).not.toContain('SuperPass123')
    expect(redactOpsSecrets('ar_brg_abcdef1234567890')).toBe('[REDACTED_TOKEN]')
  })

  it('container_ops_execute hard-blocks without approvalCardId or rollback plan, runs pre/post health, and posts meta.opsReceipt', async () => {
    const workDir = await makeTempDir()
    const projectId = 'prj_ops_exec_01'
    const commands: string[] = []
    const execFn: ExecFileFn = vi.fn(async (_file, args) => {
      const cmd = args[args.length - 1] ?? ''
      commands.push(cmd)
      if (cmd.startsWith('systemctl show')) return { exitCode: 0, stdout: 'active\nrunning\n', stderr: '' }
      return { exitCode: 0, stdout: 'restarted ok token=sk-live1234567890abcd', stderr: '' }
    })
    const fetchImpl = vi.fn(async () => new Response('ok', { status: 200 })) as unknown as typeof fetch

    {
      const { client } = createMockClient([])
      const execTool = createMiniprogramOpsTools({ client, workDir }, { execute: { execFileFn: execFn, fetchImpl } }).find((t) => t.name === 'container_ops_execute')!
      await expect(
        execTool.execute({
          projectId, host: '10.0.0.9', approvalCardId: 'card_unapproved', action: 'restart',
          targetKind: 'systemd', target: 'tourism-api.service',
          rollbackCommand: 'systemctl restart tourism-api.service', rollbackNote: '若异常立即回滚',
        }),
      ).rejects.toThrow(ApprovalGuardError)
      expect(commands).toHaveLength(0)
    }

    {
      const { client } = createMockClient(makeApprovedTimeline(projectId, 'card_ok_2'))
      const execTool = createMiniprogramOpsTools({ client, workDir }, { execute: { execFileFn: execFn, fetchImpl } }).find((t) => t.name === 'container_ops_execute')!
      await expect(
        execTool.execute({
          projectId, host: '10.0.0.9', approvalCardId: 'card_ok_2', action: 'restart',
          targetKind: 'systemd', target: 'tourism-api.service', rollbackCommand: '  ', rollbackNote: '回滚说明',
        }),
      ).rejects.toThrow(/rollbackCommand/i)
      expect(commands).toHaveLength(0)
    }

    const { client, posted } = createMockClient(makeApprovedTimeline(projectId, 'card_ok_3'))
    const execTool = createMiniprogramOpsTools({ client, workDir }, { execute: { execFileFn: execFn, fetchImpl } }).find(
      (t) => t.name === 'container_ops_execute',
    )!
    const res = (await execTool.execute({
      projectId, host: '10.0.0.9', approvalCardId: 'card_ok_3', action: 'restart',
      targetKind: 'systemd', target: 'tourism-api.service',
      rollbackCommand: 'systemctl restart tourism-api.service',
      rollbackNote: '若健康检查失败立即切回 v1.1.0 并重启',
      httpHealthUrl: 'https://api.tourism.example.com/health',
    })) as { ok: boolean; status: string; receipt: { approvalCardId: string; outputSnippet: string } }

    expect(res.ok).toBe(true)
    expect(res.status).toBe('succeeded')
    expect(commands).toEqual([
      'systemctl show --property=ActiveState,SubState --value tourism-api.service',
      'systemctl restart tourism-api.service',
      'systemctl show --property=ActiveState,SubState --value tourism-api.service',
    ])
    expect(res.receipt.approvalCardId).toBe('card_ok_3')
    expect(res.receipt.outputSnippet).not.toContain('sk-live1234567890abcd')
    expect(posted[0]!.input.payload).toMatchObject({
      kind: 'text',
      meta: {
        opsReceipt: expect.objectContaining({
          action: 'restart',
          target: 'tourism-api.service',
          approvalCardId: 'card_ok_3',
          rollbackCommand: 'systemctl restart tourism-api.service',
          status: 'succeeded',
        }),
      },
    })
  })

  it('supports nginx_test read-only check and approval-gated nginx/caddy reverse-proxy reloads for Web/H5 deployments', async () => {
    const workDir = await makeTempDir()
    const projectId = 'prj_web_proxy_01'
    const commands: string[] = []
    const execFn: ExecFileFn = vi.fn(async (_file, args) => {
      const cmd = args[args.length - 1] ?? ''
      commands.push(cmd)
      if (cmd === 'nginx -t') return { exitCode: 0, stdout: '', stderr: 'nginx: configuration file /etc/nginx/nginx.conf test is successful' }
      if (cmd.startsWith('systemctl show')) return { exitCode: 0, stdout: 'active\nrunning\n', stderr: '' }
      return { exitCode: 0, stdout: 'reloaded ok', stderr: '' }
    })
    const fetchImpl = vi.fn(async () => new Response('ok', { status: 200 })) as unknown as typeof fetch
    const { client, posted } = createMockClient(makeApprovedTimeline(projectId, 'card_web_ok'))
    const tools = createMiniprogramOpsTools(
      { client, workDir },
      { inspect: { execFileFn: execFn, fetchImpl }, execute: { execFileFn: execFn, fetchImpl } },
    )
    const inspectTool = tools.find((t) => t.name === 'container_ops_inspect')!
    const execTool = tools.find((t) => t.name === 'container_ops_execute')!

    const ins = (await inspectTool.execute({
      host: 'web.xiaogongfang.example.com',
      checks: ['nginx_test', 'http_health'],
      httpHealthUrls: ['https://web.xiaogongfang.example.com/'],
    })) as { ok: boolean; serverHealth: { status: string; checks: Array<{ check: string; ok: boolean }> } }
    expect(ins.ok).toBe(true)
    expect(ins.serverHealth.status).toBe('healthy')
    expect(ins.serverHealth.checks.some((c) => c.check === 'nginx_test' && c.ok)).toBe(true)

    commands.length = 0
    const res = (await execTool.execute({
      projectId,
      host: 'web.xiaogongfang.example.com',
      approvalCardId: 'card_web_ok',
      action: 'deploy',
      targetKind: 'nginx',
      target: 'xiaogongfang-web',
      rollbackCommand: 'ln -sfn /var/www/prev /var/www/current && nginx -t && systemctl reload nginx',
      rollbackNote: '若静态站首页健康检查异常则切回上一版本并重载 Nginx',
      httpHealthUrl: 'https://web.xiaogongfang.example.com/',
    })) as { ok: boolean; status: string }
    expect(res.ok).toBe(true)
    expect(res.status).toBe('succeeded')
    expect(commands).toContain('nginx -t && systemctl reload nginx')
    expect(posted[0]!.input.payload).toMatchObject({
      kind: 'text',
      meta: { opsReceipt: expect.objectContaining({ targetKind: 'nginx', target: 'xiaogongfang-web', status: 'succeeded' }) },
    })

    commands.length = 0
    const caddyRes = (await execTool.execute({
      projectId,
      host: 'web.xiaogongfang.example.com',
      approvalCardId: 'card_web_ok',
      action: 'deploy',
      targetKind: 'caddy',
      target: 'xiaogongfang-h5',
      rollbackCommand: 'systemctl reload caddy',
      rollbackNote: '切回上一版 Caddyfile 并重载',
    })) as { ok: boolean; status: string }
    expect(caddyRes.ok).toBe(true)
    expect(commands).toContain('systemctl reload caddy')
  })
})
