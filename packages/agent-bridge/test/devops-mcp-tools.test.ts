import { createHash } from 'node:crypto'
import { EventEmitter } from 'node:events'
import http from 'node:http'
import { PassThrough } from 'node:stream'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import type { GetEventsResponse, ProjectEvent } from '@agentrouter-top/container-protocol'
import {
  BRIDGE_MCP_TOOL_COUNT,
  McpStdioServer,
  createBridgeTools,
  listBridgeDevopsTargets,
  resolveBridgeDevopsTarget,
  runContainerSshWorkspace,
  type BridgeToolContext,
  type DevopsBridgeClient,
} from '../src/index.ts'
import {
  SshWorkspacePool,
  createSsh2TransportDriver,
  type Ssh2ChannelLike,
  type Ssh2ClientLike,
  type Ssh2SftpLike,
} from '../src/ssh-workspace/index.ts'

const TEST_HOST_KEY = Buffer.from('ssh-ed25519-test-host-key-phase2')
const TEST_HOST_FP = `SHA256:${createHash('sha256').update(TEST_HOST_KEY).digest('base64').replace(/=+$/, '')}`
const FAKE_SSH_PRIV_KEY =
  '-----BEGIN OPENSSH PRIVATE KEY-----\nSECRET_KEY_MATERIAL_DO_NOT_LEAK_999\n-----END OPENSSH PRIVATE KEY-----'

function makeApprovalEvents(cardId: string, decision?: 'approve' | 'reject'): ProjectEvent[] {
  const events: ProjectEvent[] = [
    {
      id: 'evt_1',
      seq: 1,
      projectId: 'prj_devops_1',
      createdAt: '2026-12-29T10:00:00.000Z',
      actor: { role: 'agent', id: 'agent_1', name: 'ops' },
      payload: {
        kind: 'card',
        cardId,
        status: decision === 'approve' ? 'responded' : 'pending',
        card: {
          type: 'approval_gate',
          title: '批准远程变更',
          summary: '允许写入构建配置并执行测试',
          riskLevel: 'medium',
          approvalStatus: decision === 'reject' ? 'rejected' : 'pending',
        },
      },
    } as unknown as ProjectEvent,
  ]
  if (decision) {
    events.push({
      id: 'evt_2',
      seq: 2,
      projectId: 'prj_devops_1',
      createdAt: '2026-12-29T10:01:00.000Z',
      actor: { role: 'customer', id: 'usr_owner', name: 'Owner' },
      payload: {
        kind: 'card_response',
        cardType: 'approval_gate',
        cardId,
        action: decision,
        comment: 'LGTM',
      },
    } as unknown as ProjectEvent)
  }
  return events
}

function createFakeSsh2Client(files: Map<string, string>, execLog: string[]): Ssh2ClientLike {
  const emitter = new EventEmitter()
  const fakeSftp: Ssh2SftpLike = {
    realpath(p, cb) {
      cb(null, p)
    },
    stat(p, cb) {
      if (p === '/workspace' || p === '/workspace/src') {
        cb(null, { size: 0, mode: 0o40755, mtime: 1700000000, isDirectory: () => true, isFile: () => false, isSymbolicLink: () => false })
        return
      }
      const data = files.get(p)
      if (data === undefined) {
        cb(Object.assign(new Error(`ENOENT: ${p}`), { code: 2 }))
        return
      }
      cb(null, { size: Buffer.byteLength(data), mode: 0o100644, mtime: 1700000000, isDirectory: () => false, isFile: () => true, isSymbolicLink: () => false })
    },
    lstat(p, cb) {
      this.stat(p, cb)
    },
    readdir(p, cb) {
      const entries = [...files.keys()]
        .filter((k) => k.startsWith(`${p}/`) && !k.slice(p.length + 1).includes('/'))
        .map((k) => ({
          filename: k.slice(p.length + 1),
          attrs: { size: Buffer.byteLength(files.get(k)!), mode: 0o100644, mtime: 1700000000, isDirectory: () => false, isFile: () => true, isSymbolicLink: () => false },
        }))
      cb(null, entries)
    },
    readFile(p, cb) {
      const data = files.get(p)
      if (data === undefined) {
        cb(Object.assign(new Error(`ENOENT: ${p}`), { code: 2 }))
        return
      }
      cb(null, Buffer.from(data, 'utf8'))
    },
    writeFile(p, data, optsOrCb, maybeCb) {
      files.set(p, Buffer.isBuffer(data) ? data.toString('utf8') : String(data))
      const done = typeof optsOrCb === 'function' ? optsOrCb : maybeCb
      done?.(null)
    },
    rename(oldP, newP, cb) {
      const val = files.get(oldP)
      if (val !== undefined) {
        files.set(newP, val)
        files.delete(oldP)
      }
      cb(null)
    },
    unlink(p, cb) {
      files.delete(p)
      cb(null)
    },
    mkdir(_p, optsOrCb, maybeCb) {
      const done = typeof optsOrCb === 'function' ? optsOrCb : maybeCb
      done?.(null)
    },
    chmod(_p, _m, cb) {
      cb(null)
    },
    end() {},
  }

  return Object.assign(emitter, {
    connect(cfg: { hostVerifier?: (k: Buffer) => boolean }) {
      queueMicrotask(() => {
        if (cfg.hostVerifier && !cfg.hostVerifier(TEST_HOST_KEY)) {
          emitter.emit('error', new Error('Host key verification failed'))
          return
        }
        emitter.emit('ready')
      })
    },
    sftp(cb: (err: Error | null | undefined, sftp?: Ssh2SftpLike) => void) {
      cb(null, fakeSftp)
    },
    exec(command: string, cb: (err: Error | null | undefined, stream?: Ssh2ChannelLike) => void) {
      execLog.push(command)
      const chEmitter = new EventEmitter()
      const ch = Object.assign(chEmitter, {
        stderr: new EventEmitter(),
        close() {},
      }) as unknown as Ssh2ChannelLike
      cb(null, ch)
      queueMicrotask(() => {
        if (command.includes('LEAK_TEST')) {
          chEmitter.emit('data', Buffer.from(`echo ${FAKE_SSH_PRIV_KEY}\n`))
        } else {
          chEmitter.emit('data', Buffer.from(`OK:${command.slice(0, 60)}\n`))
        }
        chEmitter.emit('close', 0)
      })
    },
    end() {
      emitter.emit('close')
    },
    destroy() {
      emitter.emit('close')
    },
  }) as unknown as Ssh2ClientLike
}

describe('Phase 2 DevOps MCP Tools: Registration, Track 1 Targets Client & container_ssh_workspace', () => {
  let mockBridgeServer: http.Server
  let mockBridgeBaseUrl = ''
  const receivedHeaders: Array<{ url: string; method: string; projectId?: string; auth?: string }> = []
  let targetPolicyMode: 'approval_gated' | 'trusted_operator' | 'read_only' = 'approval_gated'

  beforeAll(async () => {
    mockBridgeServer = http.createServer((req, res) => {
      receivedHeaders.push({
        url: req.url ?? '',
        method: req.method ?? '',
        projectId: String(req.headers['x-bridge-project-id'] ?? ''),
        auth: String(req.headers.authorization ?? ''),
      })
      if (req.headers['x-bridge-project-id'] !== 'prj_devops_1') {
        res.writeHead(403, { 'content-type': 'application/json' })
        res.end(JSON.stringify({ error: { code: 'forbidden', message: 'project scope mismatch' } }))
        return
      }
      if (req.method === 'GET' && req.url?.startsWith('/api/bridge/v1/projects/prj_devops_1/devops-targets')) {
        res.writeHead(200, { 'content-type': 'application/json' })
        res.end(
          JSON.stringify({
            targets: [
              {
                id: 'tgt_ssh_1',
                projectId: 'prj_devops_1',
                kind: 'ssh_host',
                label: 'Build Linux Host',
                config: {
                  host: '203.0.113.10',
                  port: 22,
                  user: 'builder',
                  workspaceRoot: '/workspace',
                  knownHostsEntries: [],
                  pinnedFingerprints: [TEST_HOST_FP],
                  policyMode: targetPolicyMode,
                  authKind: 'private_key',
                },
                hasSecret: true,
                secretHint: 'ed25519...ok',
                secretUpdatedAt: '2026-12-29T10:00:00.000Z',
              },
            ],
          }),
        )
        return
      }
      if (req.method === 'POST' && req.url === '/api/bridge/v1/projects/prj_devops_1/devops-targets/tgt_ssh_1/resolve') {
        res.writeHead(200, { 'content-type': 'application/json', 'cache-control': 'no-store' })
        res.end(
          JSON.stringify({
            target: {
              id: 'tgt_ssh_1',
              projectId: 'prj_devops_1',
              kind: 'ssh_host',
              label: 'Build Linux Host',
              config: {
                host: '203.0.113.10',
                port: 22,
                user: 'builder',
                workspaceRoot: '/workspace',
                knownHostsEntries: [],
                pinnedFingerprints: [TEST_HOST_FP],
                policyMode: targetPolicyMode,
                authKind: 'private_key',
              },
              hasSecret: true,
              secretHint: 'ed25519...ok',
            },
            secret: { privateKey: FAKE_SSH_PRIV_KEY },
          }),
        )
        return
      }
      res.writeHead(404)
      res.end()
    })
    await new Promise<void>((resolve) => mockBridgeServer.listen(0, '127.0.0.1', () => resolve()))
    const addr = mockBridgeServer.address() as { port: number }
    mockBridgeBaseUrl = `http://127.0.0.1:${addr.port}`
  })

  afterAll(async () => {
    await new Promise<void>((resolve) => mockBridgeServer.close(() => resolve()))
  })

  it('registers all 3 Phase 2 DevOps tools in BRIDGE_MCP_TOOL_COUNT=72, ops profile, and MCP JSON-RPC', async () => {
    expect(BRIDGE_MCP_TOOL_COUNT).toBe(72)
    const stubClient = { baseUrl: mockBridgeBaseUrl, token: 'ar_brg_test', agentId: 'ops_1' }
    const toolCtx = { client: stubClient, heartbeats: {}, workDir: '/tmp/ar-devops-test' } as unknown as BridgeToolContext
    const fullTools = createBridgeTools(toolCtx)
    expect(fullTools).toHaveLength(72)

    const opsTools = createBridgeTools(toolCtx, { profile: 'ops' })
    const opsNames = new Set(opsTools.map((t) => t.name))
    expect(opsNames.has('container_ssh_workspace')).toBe(true)
    expect(opsNames.has('container_web_deploy')).toBe(true)
    expect(opsNames.has('container_git_workspace')).toBe(true)

    const output = new PassThrough()
    const chunks: string[] = []
    output.on('data', (c) => chunks.push(c.toString('utf8')))
    const server = new McpStdioServer({ tools: opsTools, toolProfile: 'ops', output })
    await server.handleLine(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} }))
    const resp = JSON.parse(chunks.join('').trim()) as {
      result: { tools: Array<{ name: string; inputSchema: { type: string } }> }
    }
    for (const name of ['container_ssh_workspace', 'container_web_deploy', 'container_git_workspace']) {
      const found = resp.result.tools.find((t) => t.name === name)
      expect(found?.inputSchema.type).toBe('object')
    }
  })

  it('resolves Track 1 Bridge targets with strict X-Bridge-Project-Id header and executes SSH read/write/approval_gate', async () => {
    const files = new Map<string, string>([['/workspace/README.md', 'hello world\n']])
    const execLog: string[] = []
    const pool = new SshWorkspacePool({
      driver: createSsh2TransportDriver({ createClient: () => createFakeSsh2Client(files, execLog) }),
    })

    let currentEvents: ProjectEvent[] = makeApprovalEvents('card_ssh_ok', 'approve')
    const client: DevopsBridgeClient = {
      baseUrl: mockBridgeBaseUrl,
      token: 'ar_brg_secret_token',
      agentId: 'ops_agent',
      getEvents: async (): Promise<GetEventsResponse> => ({
        projectId: 'prj_devops_1',
        events: currentEvents,
        lastSeq: currentEvents.length,
        hasMore: false,
      }),
    }

    const listed = await listBridgeDevopsTargets(client, 'prj_devops_1', 'ssh_host')
    expect(listed).toHaveLength(1)
    expect(listed[0]?.id).toBe('tgt_ssh_1')
    const resolved = await resolveBridgeDevopsTarget(client, 'prj_devops_1', 'tgt_ssh_1', 'ssh_host')
    expect(resolved.secret?.privateKey).toContain('BEGIN OPENSSH PRIVATE KEY')
    expect(receivedHeaders.some((h) => h.projectId === 'prj_devops_1' && h.auth === 'Bearer ar_brg_secret_token')).toBe(true)

    // 1. Read-only file runs directly without approvalCardId
    targetPolicyMode = 'approval_gated'
    const readRes = await runContainerSshWorkspace(client, { projectId: 'prj_devops_1', action: 'read_file', path: 'README.md' }, { pool })
    expect(readRes.ok).toBe(true)
    expect((readRes.result as { content: string }).content).toBe('hello world\n')
    expect(JSON.stringify(readRes)).not.toContain('SECRET_KEY_MATERIAL_DO_NOT_LEAK_999')

    // 2. Mutating write_file fails closed without approvalCardId or while pending
    await expect(
      runContainerSshWorkspace(client, { projectId: 'prj_devops_1', action: 'write_file', path: 'app.ts', content: 'export const x = 1\n' }, { pool }),
    ).rejects.toThrow(/Approval required/i)

    currentEvents = makeApprovalEvents('card_ssh_pending')
    await expect(
      runContainerSshWorkspace(
        client,
        { projectId: 'prj_devops_1', action: 'write_file', path: 'app.ts', content: 'export const x = 1\n', approvalCardId: 'card_ssh_pending' },
        { pool },
      ),
    ).rejects.toThrow(/Approval rejected/i)

    // 3. Mutating write_file succeeds with customer-approved approvalCardId
    currentEvents = makeApprovalEvents('card_ssh_ok', 'approve')
    const writeRes = await runContainerSshWorkspace(
      client,
      { projectId: 'prj_devops_1', action: 'write_file', path: 'app.ts', content: 'export const x = 1\n', approvalCardId: 'card_ssh_ok' },
      { pool },
    )
    expect(writeRes.ok).toBe(true)
    expect(files.get('/workspace/app.ts')).toBe('export const x = 1\n')

    // 4. trusted_operator allows non-protected builds, yet STILL UNCONDITIONALLY HARD-BLOCKS force/protected pushes!
    targetPolicyMode = 'trusted_operator'
    const buildRes = await runContainerSshWorkspace(client, { projectId: 'prj_devops_1', action: 'exec', command: 'npm run build' }, { pool })
    expect(buildRes.ok).toBe(true)

    for (const dangerous of [
      'git push origin main',
      'git push origin HEAD:master',
      'git push origin production',
      'git push --force origin xgf/fix-1',
      'git push -f origin xgf/fix-1',
      'git push origin +xgf/fix-1:xgf/fix-1',
      'sh -c "git -C repo push origin main"',
      'git push',
    ]) {
      await expect(
        runContainerSshWorkspace(client, { projectId: 'prj_devops_1', action: 'exec', command: dangerous }, { pool }),
      ).rejects.toThrow(/Blocked|Force pushes/i)
    }

    // 5. Redacts private key material even if remote stdout echoes it
    const leakCheck = await runContainerSshWorkspace(client, { projectId: 'prj_devops_1', action: 'exec', command: 'echo LEAK_TEST' }, { pool })
    expect(JSON.stringify(leakCheck)).not.toContain('SECRET_KEY_MATERIAL_DO_NOT_LEAK_999')

    await pool.closeAll()
  })
})
