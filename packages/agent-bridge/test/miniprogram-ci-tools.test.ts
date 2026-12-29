import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { PassThrough } from 'node:stream'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type {
  GetEventsResponse,
  PostAgentEventInput,
  PostEventResponse,
  ProjectEvent,
} from '@agentrouter-top/container-protocol'
import { McpStdioServer } from '../src/mcp-server.ts'
import {
  ApprovalGuardError,
  type ExecFileFn,
  type MpBridgeClient,
} from '../src/miniprogram-ops/index.ts'
import { getProjectSandboxDir } from '../src/sandbox.ts'
import {
  BRIDGE_MCP_TOOL_COUNT,
  createBridgeTools,
  createMiniprogramOpsTools,
  type BridgeToolContext,
} from '../src/tools.ts'

const VALID_PNG = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
])

const tempDirs: string[] = []
afterEach(async () => {
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true }).catch(() => {})
  }
})

async function makeTempDir(): Promise<string> {
  const dir = await mkdtemp(path.join(os.tmpdir(), 'ar-mp-ci-test-'))
  tempDirs.push(dir)
  return dir
}

function makeApprovalTimeline(
  projectId: string,
  cardId: string,
  options: {
    cardType?: 'approval_gate' | 'analysis_report'
    status?: 'open' | 'responded' | 'expired' | 'superseded'
    expiresAt?: string
    responses?: Array<{ action: 'approve' | 'reject' | 'request_revision'; seq?: number }>
  } = {},
): ProjectEvent[] {
  const cardType = options.cardType ?? 'approval_gate'
  const cardEvent: ProjectEvent = {
    seq: 10,
    id: 'evt_card_10',
    projectId,
    actor: { role: 'agent', id: 'agent_ops_1', name: 'ops-agent' },
    createdAt: '2026-12-29T10:00:00.000Z',
    payload: {
      kind: 'card',
      cardId,
      status: options.status ?? 'open',
      card:
        cardType === 'approval_gate'
          ? {
              type: 'approval_gate',
              title: '发布体验版审批',
              summary: '请客户确认上传体验版',
              scopeItems: [{ label: '上传体验版', included: true }],
              requireCreditHold: false,
              approveLabel: '批准',
              reviseLabel: '修改',
              rejectLabel: '取消',
              ...(options.expiresAt ? { expiresAt: options.expiresAt } : {}),
            }
          : {
              type: 'analysis_report',
              title: '分析报告',
              summary: '非审批卡',
              severity: 'info',
              metrics: [],
              sections: [{ id: 'sec_1', heading: '概览', bullets: [], items: [], body: '非审批卡' }],
              risks: [],
            },
    },
  }
  const respEvents: ProjectEvent[] = (options.responses ?? []).map((r, idx) => ({
    seq: r.seq ?? 11 + idx,
    id: `evt_resp_${11 + idx}`,
    projectId,
    actor: { role: 'customer', id: 'cust_zhang_1', name: '张老板' },
    createdAt: `2026-12-29T10:0${idx + 1}:00.000Z`,
    payload: {
      kind: 'card_response',
      cardId,
      cardType,
      action: r.action,
      comment: r.action === 'approve' ? '同意上传' : '暂缓',
    },
  }))
  return [cardEvent, ...respEvents]
}

function createMockClient(events: ProjectEvent[] = []) {
  const uploaded: Array<{ projectId: string; area: string; path: string; filename: string; mimeType?: string; bytes: number }> = []
  const posted: Array<{ projectId: string; input: PostAgentEventInput }> = []
  let nextSeq = 100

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
    uploadFile: vi.fn(async (projectId, input) => {
      uploaded.push({
        projectId,
        area: input.area,
        path: input.path,
        filename: input.filename,
        mimeType: input.mimeType,
        bytes: input.data.byteLength,
      })
      return {
        file: {
          id: 'file_qr_01',
          filename: input.filename,
          path: input.path,
          bytes: input.data.byteLength,
          sha256: 'a'.repeat(64),
        },
      }
    }),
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
  return { client, uploaded, posted }
}

describe('Mini-Program CI Tools & Registration (PR 2)', () => {
  it('registers all 5 tools in BRIDGE_MCP_TOOL_COUNT=72, ops profile, and MCP JSON-RPC', async () => {
    const workDir = await makeTempDir()
    const { client } = createMockClient()
    const fullTools = createBridgeTools(
      { client, heartbeats: {}, workDir } as unknown as BridgeToolContext,
      { profile: 'full' },
    )
    expect(BRIDGE_MCP_TOOL_COUNT).toBe(72)
    expect(fullTools).toHaveLength(72)

    const opsTools = createBridgeTools(
      { client, heartbeats: {}, workDir } as unknown as BridgeToolContext,
      { profile: 'ops' },
    )
    const opsNames = new Set(opsTools.map((t) => t.name))
    for (const name of [
      'container_mp_preview',
      'container_mp_upload',
      'container_ops_inspect',
      'container_ops_logs',
      'container_ops_execute',
    ]) {
      expect(opsNames.has(name)).toBe(true)
    }

    const output = new PassThrough()
    const server = new McpStdioServer({ tools: opsTools, toolProfile: 'ops', output })
    const chunks: string[] = []
    output.on('data', (c) => chunks.push(c.toString('utf8')))
    await server.handleLine(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }))
    const resp = JSON.parse(chunks.join('').trim()) as {
      result: { tools: Array<{ name: string; inputSchema: Record<string, unknown> }> }
    }
    const mpUpload = resp.result.tools.find((t) => t.name === 'container_mp_upload')
    expect(mpUpload?.inputSchema.type).toBe('object')
    expect(mpUpload?.inputSchema.required).toContain('approvalCardId')
  })

  it('container_mp_preview returns Chinese setup_required checklist, rejects traversal & inline PEM keys, and uploads QR PNG', async () => {
    const workDir = await makeTempDir()
    const projectId = 'prj_mp_tour_01'
    const sandboxDir = getProjectSandboxDir(workDir, projectId)
    await mkdir(sandboxDir, { recursive: true })
    const { client, uploaded } = createMockClient()

    const execStub: ExecFileFn = vi.fn(async (_file, args) => {
      if (args[0] === '--version') return { exitCode: 1, stdout: '', stderr: 'not found' }
      throw new Error('Unexpected exec')
    })
    const previewUnbound = createMiniprogramOpsTools(
      { client, workDir },
      { mp: { execFileFn: execStub, env: {} } },
    ).find((t) => t.name === 'container_mp_preview')!

    const setupRes = (await previewUnbound.execute({ projectId, framework: 'uni-app' })) as {
      ok: boolean; status: string; missing: string[]; checklist: string[]
    }
    expect(setupRes.ok).toBe(false)
    expect(setupRes.status).toBe('setup_required')
    expect(setupRes.missing).toEqual(expect.arrayContaining(['appid', 'private_key_path', 'miniprogram_ci_cli']))
    expect(setupRes.checklist.join('\n')).toContain('AR_MP_PRIVATE_KEY_PATH')

    await expect(previewUnbound.execute({ projectId, projectSubdir: '../../etc' })).rejects.toThrow(/out-of-sandbox|symlink/i)
    await expect(
      previewUnbound.execute({
        projectId,
        appId: 'wx1234567890abcdef',
        privateKeyPath: '-----BEGIN RSA PRIVATE KEY-----\nMIIEowIBAAKCAQEA...\n-----END RSA PRIVATE KEY-----',
      }),
    ).rejects.toThrow(/never inline private key/i)

    const keyFile = path.join(workDir, 'private.wx1234567890abcdef.key')
    await writeFile(keyFile, 'dummy-key-file', 'utf8')
    await mkdir(path.join(sandboxDir, 'dist', 'build', 'mp-weixin'), { recursive: true })

    const calls: Array<{ file: string; args: readonly string[] }> = []
    const happyExec: ExecFileFn = vi.fn(async (file, args) => {
      calls.push({ file, args })
      if (args[0] === '--version') return { exitCode: 0, stdout: 'miniprogram-ci 2.0.0', stderr: '' }
      if (file === 'npm') return { exitCode: 0, stdout: 'uni build ok', stderr: '' }
      if (args[0] === 'preview') {
        const outIdx = args.indexOf('--qrcode-output')
        await writeFile(args[outIdx + 1]!, VALID_PNG)
        return { exitCode: 0, stdout: `preview ok key=${keyFile} Bearer supersecrettoken123456`, stderr: '' }
      }
      return { exitCode: 0, stdout: '', stderr: '' }
    })

    const previewReady = createMiniprogramOpsTools(
      { client, workDir },
      { mp: { execFileFn: happyExec, env: { AR_MP_APPID: 'wx1234567890abcdef', AR_MP_PRIVATE_KEY_PATH: keyFile } } },
    ).find((t) => t.name === 'container_mp_preview')!

    const okRes = (await previewReady.execute({
      projectId,
      framework: 'uni-app',
      buildPreset: 'npm:build:mp-weixin',
      version: '1.0.2',
      desc: '景区门票预约体验版预览',
    })) as { ok: boolean; status: string; deliverablePath: string; cliOutputSnippet: string; qrBytes: number }

    expect(okRes.ok).toBe(true)
    expect(okRes.status).toBe('ready')
    expect(okRes.deliverablePath).toBe('miniprogram-preview-qr.png')
    expect(okRes.qrBytes).toBe(VALID_PNG.byteLength)
    expect(okRes.cliOutputSnippet).not.toContain('supersecrettoken123456')
    expect(okRes.cliOutputSnippet).not.toContain(keyFile)
    expect(uploaded[0]).toMatchObject({ projectId, area: 'deliverables', path: 'miniprogram-preview-qr.png', mimeType: 'image/png' })
    expect(calls.some((c) => c.file === 'npm' && c.args.join(' ') === 'run build:mp-weixin')).toBe(true)
    expect(calls.find((c) => c.args[0] === 'preview')?.args.slice(0, 3)).toEqual(['preview', '--type', 'miniProgram'])
  })

  it('container_mp_upload hard-blocks without approved approval_gate and emits sanitized meta.mpUploadReceipt when approved', async () => {
    const workDir = await makeTempDir()
    const projectId = 'prj_mp_upload_01'
    await mkdir(getProjectSandboxDir(workDir, projectId), { recursive: true })
    const keyFile = path.join(workDir, 'private.wxabcdef1234567890.key')
    await writeFile(keyFile, 'dummy-key', 'utf8')
    const env = { AR_MP_APPID: 'wxabcdef1234567890', AR_MP_PRIVATE_KEY_PATH: keyFile }

    const execFn: ExecFileFn = vi.fn(async (_file, args) => {
      if (args[0] === '--version') return { exitCode: 0, stdout: '2.0.0', stderr: '' }
      return { exitCode: 0, stdout: 'upload ok -----BEGIN RSA PRIVATE KEY-----\nSECRET\n-----END RSA PRIVATE KEY-----', stderr: '' }
    })

    for (const [cardId, timeline] of [
      ['card_missing', [] as ProjectEvent[]],
      ['card_pending', makeApprovalTimeline(projectId, 'card_pending', { responses: [] })],
      ['card_rejected', makeApprovalTimeline(projectId, 'card_rejected', { responses: [{ action: 'approve' }, { action: 'reject' }] })],
      ['card_expired', makeApprovalTimeline(projectId, 'card_expired', { expiresAt: '2026-12-01T00:00:00.000Z', responses: [{ action: 'approve' }] })],
      ['card_wrong', makeApprovalTimeline(projectId, 'card_wrong', { cardType: 'analysis_report', responses: [{ action: 'approve' }] })],
    ] as const) {
      const { client } = createMockClient([...timeline])
      const tool = createMiniprogramOpsTools(
        { client, workDir },
        { mp: { execFileFn: execFn, env, approvalOptions: { now: () => new Date('2026-12-29T12:00:00.000Z') } } },
      ).find((t) => t.name === 'container_mp_upload')!
      await expect(tool.execute({ projectId, approvalCardId: cardId, version: '1.1.0', desc: '正式体验版' })).rejects.toThrow(ApprovalGuardError)
    }
    expect(execFn).not.toHaveBeenCalled()

    const { client, posted } = createMockClient(
      makeApprovalTimeline(projectId, 'card_ok', {
        expiresAt: '2026-12-30T00:00:00.000Z',
        responses: [{ action: 'approve' }],
      }),
    )
    const tool = createMiniprogramOpsTools(
      { client, workDir },
      { mp: { execFileFn: execFn, env, approvalOptions: { now: () => new Date('2026-12-29T12:00:00.000Z') } } },
    ).find((t) => t.name === 'container_mp_upload')!

    const res = (await tool.execute({
      projectId,
      approvalCardId: 'card_ok',
      version: '1.1.0',
      desc: '景区预约v1.1.0体验版',
    })) as { ok: boolean; status: string; receipt: { approvalCardId: string; outputSnippet: string } }

    expect(res.ok).toBe(true)
    expect(res.status).toBe('uploaded')
    expect(res.receipt.approvalCardId).toBe('card_ok')
    expect(res.receipt.outputSnippet).toContain('[REDACTED_PRIVATE_KEY]')
    expect(res.receipt.outputSnippet).not.toContain('SECRET')
    expect(posted[0]!.input.payload).toMatchObject({
      kind: 'text',
      meta: { mpUploadReceipt: expect.objectContaining({ version: '1.1.0', approvalCardId: 'card_ok' }) },
    })
  })

  it('supports projectType=miniGame on preview & approval-gated upload plus Web/H5 build presets (npm:build, vite:build, next:build)', async () => {
    const workDir = await makeTempDir()
    const projectId = 'prj_mg_01'
    const sandboxDir = getProjectSandboxDir(workDir, projectId)
    await mkdir(path.join(sandboxDir, 'build', 'wechatgame'), { recursive: true })
    const keyFile = path.join(workDir, 'private.wx9876543210fedcba.key')
    await writeFile(keyFile, 'dummy-key', 'utf8')
    const env = { AR_MP_APPID: 'wx9876543210fedcba', AR_MP_PRIVATE_KEY_PATH: keyFile }

    const calls: Array<{ file: string; args: readonly string[] }> = []
    const execFn: ExecFileFn = vi.fn(async (file, args) => {
      calls.push({ file, args })
      if (args[0] === '--version') return { exitCode: 0, stdout: '2.0.0', stderr: '' }
      if (args[0] === 'preview') {
        await writeFile(args[args.indexOf('--qrcode-output') + 1]!, VALID_PNG)
      }
      return { exitCode: 0, stdout: 'ok', stderr: '' }
    })

    // 1. miniGame preview with vite:build preset
    const { client, posted } = createMockClient(
      makeApprovalTimeline(projectId, 'card_mg_ok', { responses: [{ action: 'approve' }] }),
    )
    const tools = createMiniprogramOpsTools({ client, workDir }, { mp: { execFileFn: execFn, env } })
    const preview = tools.find((t) => t.name === 'container_mp_preview')!
    const upload = tools.find((t) => t.name === 'container_mp_upload')!

    const pRes = (await preview.execute({
      projectId,
      projectType: 'miniGame',
      framework: 'cocos',
      buildPreset: 'vite:build',
      version: '0.2.0',
      desc: '休闲消消乐小游戏体验预览',
    })) as { ok: boolean; projectType: string; framework: string }

    expect(pRes.ok).toBe(true)
    expect(pRes.projectType).toBe('miniGame')
    expect(calls.some((c) => c.file === 'npx' && c.args.join(' ') === '--no-install vite build')).toBe(true)
    const prevCall = calls.find((c) => c.args[0] === 'preview')!
    expect(prevCall.args.slice(0, 3)).toEqual(['preview', '--type', 'miniGame'])

    // 2. miniGame upload hard-blocks unapproved card, then succeeds with approved card & npm:build/next:build
    await expect(
      upload.execute({ projectId, projectType: 'miniGame', approvalCardId: 'card_missing', version: '0.2.0', desc: '小游戏提审' }),
    ).rejects.toThrow(ApprovalGuardError)

    const uRes = (await upload.execute({
      projectId,
      projectType: 'miniGame',
      framework: 'cocos',
      buildPreset: 'next:build',
      approvalCardId: 'card_mg_ok',
      version: '0.2.0',
      desc: '休闲消消乐小游戏体验版',
    })) as { ok: boolean; receipt: { projectType: string; summary: string } }

    expect(uRes.ok).toBe(true)
    expect(uRes.receipt.projectType).toBe('miniGame')
    expect(uRes.receipt.summary).toContain('微信小游戏')
    expect(calls.some((c) => c.file === 'npx' && c.args.join(' ') === '--no-install next build')).toBe(true)
    const upCall = calls.find((c) => c.args[0] === 'upload')!
    expect(upCall.args.slice(0, 3)).toEqual(['upload', '--type', 'miniGame'])
    expect(posted[0]!.input.payload).toMatchObject({
      kind: 'text',
      meta: { mpUploadReceipt: expect.objectContaining({ projectType: 'miniGame', version: '0.2.0' }) },
    })
    await preview.execute({ projectId, projectType: 'miniGame', framework: 'cocos', buildPreset: 'npm:build', version: '0.2.1', desc: 'H5/小游戏 npm build 校验' })
    expect(calls.some((c) => c.file === 'npm' && c.args.join(' ') === 'run build')).toBe(true)
  })
})
