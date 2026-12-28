import { mkdtemp, mkdir, rm, symlink } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { signExecToken } from '../src/auth.ts'
import { LocalProcessExecutor } from '../src/executor.ts'
import { createSandboxServer, type SandboxServerHandle } from '../src/server.ts'
import { SandboxError, type ExecNdjsonEvent, type ExecResult } from '../src/types.ts'

const TOKEN_SECRET = 'sandboxd-http-e2e-hmac-secret-0123456789'

async function createDirLink(target: string, linkPath: string): Promise<void> {
  if (process.platform === 'win32') {
    await symlink(target, linkPath, 'junction')
  } else {
    await symlink(target, linkPath, 'dir')
  }
}

describe('sandboxd HTTP + NDJSON Server E2E', () => {
  let tempRoot: string
  let sandboxRoot: string
  let outsideDir: string
  let serverHandle: SandboxServerHandle
  let baseUrl: string

  beforeEach(async () => {
    tempRoot = await mkdtemp(path.join(os.tmpdir(), 'ar-sbx-http-'))
    sandboxRoot = path.join(tempRoot, 'workspaces')
    outsideDir = path.join(tempRoot, 'outside')
    await mkdir(path.join(sandboxRoot, 'prj_alpha', 'working'), { recursive: true })
    await mkdir(path.join(sandboxRoot, 'prj_beta', 'working'), { recursive: true })
    await mkdir(outsideDir, { recursive: true })

    serverHandle = createSandboxServer({
      tokenSecret: TOKEN_SECRET,
      sandboxRoot,
      executor: new LocalProcessExecutor({ killGraceMs: 150 }),
      maxConcurrentExecs: 4,
      defaultTimeoutMs: 10_000,
      maxTimeoutMs: 30_000,
      heartbeatIntervalMs: 500,
    })
    const bound = await serverHandle.listen(0, '127.0.0.1')
    baseUrl = bound.baseUrl
  })

  afterEach(async () => {
    await serverHandle.close()
    await rm(tempRoot, { recursive: true, force: true })
  })

  it('fails closed on missing secret or sensitive sandboxRoot at server creation', () => {
    expect(() =>
      createSandboxServer({
        tokenSecret: '',
        sandboxRoot,
        executor: new LocalProcessExecutor(),
      }),
    ).toThrow(SandboxError)

    expect(() =>
      createSandboxServer({
        tokenSecret: TOKEN_SECRET,
        sandboxRoot: '/etc',
        executor: new LocalProcessExecutor(),
      }),
    ).toThrow(SandboxError)
  })

  it('serves GET /healthz with daemon status', async () => {
    const res = await fetch(`${baseUrl}/healthz`)
    expect(res.status).toBe(200)
    const body = (await res.json()) as Record<string, unknown>
    expect(body.ok).toBe(true)
    expect(body.service).toBe('sandboxd')
    expect(body.backend).toBe('local')
    expect(body.activeExecs).toBe(0)
  })

  it('executes POST /v1/exec in JSON mode and enforces single-use token replay rejection', async () => {
    const token = signExecToken(
      { projectId: 'prj_alpha', workspaceRoot: 'prj_alpha', ttlSec: 120 },
      TOKEN_SECRET,
    )

    const res = await fetch(`${baseUrl}/v1/exec`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        projectId: 'prj_alpha',
        cwd: 'working',
        command:
          'node -e "const fs=require(\'fs\'); fs.writeFileSync(\'hello.txt\',\'hi\'); console.log(\'OK_OUT\'); console.error(\'OK_ERR\')"',
      }),
    })

    expect(res.status).toBe(200)
    const result = (await res.json()) as ExecResult
    expect(result.exitCode).toBe(0)
    expect(result.timedOut).toBe(false)
    expect(result.cancelled).toBe(false)
    expect(result.truncated).toBe(false)
    expect(result.stdout).toContain('OK_OUT')
    expect(result.stderr).toContain('OK_ERR')
    expect(result.durationMs).toBeGreaterThanOrEqual(0)
    expect(result.artifactsDiff.created).toEqual(['working/hello.txt'])

    // Replaying the same single-use token must fail with 401 TOKEN_REPLAYED
    const replayRes = await fetch(`${baseUrl}/v1/exec`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        projectId: 'prj_alpha',
        command: 'node -e "console.log(1)"',
      }),
    })
    expect(replayRes.status).toBe(401)
    const replayErr = (await replayRes.json()) as { code: string }
    expect(replayErr.code).toBe('TOKEN_REPLAYED')
  })

  it('streams NDJSON events when stream=true is requested', async () => {
    const token = signExecToken(
      { projectId: 'prj_alpha', workspaceRoot: 'prj_alpha', ttlSec: 120 },
      TOKEN_SECRET,
    )

    const res = await fetch(`${baseUrl}/v1/exec`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
      },
      body: JSON.stringify({
        projectId: 'prj_alpha',
        cwd: 'working',
        stream: true,
        command: 'node -e "console.log(\'LINE_1\'); console.error(\'ERR_1\')"',
      }),
    })

    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toContain('application/x-ndjson')
    expect(res.headers.get('x-exec-id')).toMatch(/^exec_/)

    const text = await res.text()
    const events = text
      .trim()
      .split('\n')
      .map((line) => JSON.parse(line) as ExecNdjsonEvent)

    expect(events[0]?.type).toBe('start')
    expect(events.some((e) => e.type === 'stdout' && e.data.includes('LINE_1'))).toBe(true)
    expect(events.some((e) => e.type === 'stderr' && e.data.includes('ERR_1'))).toBe(true)
    const exitEvent = events[events.length - 1]
    expect(exitEvent?.type).toBe('exit')
    if (exitEvent?.type === 'exit') {
      expect(exitEvent.exitCode).toBe(0)
      expect(exitEvent.timedOut).toBe(false)
    }
  })

  it('rejects unauthenticated, expired, cross-project, and traversal/symlink requests', async () => {
    // Missing token
    const noAuth = await fetch(`${baseUrl}/v1/exec`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ projectId: 'prj_alpha', command: 'echo hi' }),
    })
    expect(noAuth.status).toBe(401)

    // Expired token
    const expiredToken = signExecToken(
      { projectId: 'prj_alpha', workspaceRoot: 'prj_alpha', ttlSec: 10 },
      TOKEN_SECRET,
      { nowMs: Date.now() - 60_000 },
    )
    const expiredRes = await fetch(`${baseUrl}/v1/exec`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${expiredToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ projectId: 'prj_alpha', command: 'echo hi' }),
    })
    expect(expiredRes.status).toBe(401)

    // Cross-project token rejection
    const alphaToken = signExecToken(
      { projectId: 'prj_alpha', workspaceRoot: 'prj_alpha', ttlSec: 120 },
      TOKEN_SECRET,
    )
    const crossRes = await fetch(`${baseUrl}/v1/exec`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${alphaToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ projectId: 'prj_beta', command: 'echo hi' }),
    })
    expect(crossRes.status).toBe(403)
    expect(((await crossRes.json()) as { code: string }).code).toBe('TOKEN_PROJECT_MISMATCH')

    // Path traversal rejection
    const travToken = signExecToken(
      { projectId: 'prj_alpha', workspaceRoot: 'prj_alpha', ttlSec: 120 },
      TOKEN_SECRET,
    )
    const travRes = await fetch(`${baseUrl}/v1/exec`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${travToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ projectId: 'prj_alpha', cwd: '../../outside', command: 'echo hi' }),
    })
    expect(travRes.status).toBe(403)
    expect(((await travRes.json()) as { code: string }).code).toBe('PATH_TRAVERSAL_REJECTED')

    // Symlink escape rejection
    await createDirLink(outsideDir, path.join(sandboxRoot, 'prj_alpha', 'working', 'sym-out'))
    const symToken = signExecToken(
      { projectId: 'prj_alpha', workspaceRoot: 'prj_alpha', ttlSec: 120 },
      TOKEN_SECRET,
    )
    const symRes = await fetch(`${baseUrl}/v1/exec`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${symToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({ projectId: 'prj_alpha', cwd: 'working/sym-out', command: 'echo hi' }),
    })
    expect(symRes.status).toBe(403)
    expect(((await symRes.json()) as { code: string }).code).toBe('SYMLINK_ESCAPE_REJECTED')
  })

  it('enforces timeout and output truncation via POST /v1/exec', async () => {
    const timeoutToken = signExecToken(
      { projectId: 'prj_alpha', workspaceRoot: 'prj_alpha', ttlSec: 120 },
      TOKEN_SECRET,
    )
    const timeoutRes = await fetch(`${baseUrl}/v1/exec`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${timeoutToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        projectId: 'prj_alpha',
        timeoutMs: 250,
        command: 'node -e "setTimeout(() => {}, 30000)"',
      }),
    })
    expect(timeoutRes.status).toBe(200)
    const timeoutBody = (await timeoutRes.json()) as ExecResult
    expect(timeoutBody.timedOut).toBe(true)
    expect(timeoutBody.exitCode).toBeNull()

    const truncToken = signExecToken(
      { projectId: 'prj_alpha', workspaceRoot: 'prj_alpha', ttlSec: 120 },
      TOKEN_SECRET,
    )
    const truncRes = await fetch(`${baseUrl}/v1/exec`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${truncToken}`, 'Content-Type': 'application/json' },
      body: JSON.stringify({
        projectId: 'prj_alpha',
        maxOutputBytes: 256,
        command: 'node -e "process.stdout.write(\'X\'.repeat(10000))"',
      }),
    })
    expect(truncRes.status).toBe(200)
    const truncBody = (await truncRes.json()) as ExecResult
    expect(truncBody.truncated).toBe(true)
    expect(truncBody.stdout.length).toBe(256)
  })

  it('cancels an active execution via POST /v1/exec/:execId/cancel and blocks cross-project cancel', async () => {
    const execToken = signExecToken(
      { projectId: 'prj_alpha', workspaceRoot: 'prj_alpha', ttlSec: 120 },
      TOKEN_SECRET,
    )
    const betaToken = signExecToken(
      { projectId: 'prj_beta', workspaceRoot: 'prj_beta', ttlSec: 120 },
      TOKEN_SECRET,
    )
    const alphaCancelToken = signExecToken(
      { projectId: 'prj_alpha', workspaceRoot: 'prj_alpha', ttlSec: 120 },
      TOKEN_SECRET,
    )

    const streamRes = await fetch(`${baseUrl}/v1/exec`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${execToken}`,
        'Content-Type': 'application/json',
        Accept: 'application/x-ndjson',
      },
      body: JSON.stringify({
        projectId: 'prj_alpha',
        command: 'node -e "console.log(\'RUNNING\'); setTimeout(() => {}, 30000)"',
      }),
    })

    expect(streamRes.status).toBe(200)
    const execId = streamRes.headers.get('x-exec-id')
    expect(execId).toMatch(/^exec_/)

    const reader = streamRes.body!.getReader()
    const decoder = new TextDecoder()
    let buffer = ''
    const events: ExecNdjsonEvent[] = []
    let crossCancelChecked = false

    while (true) {
      const { value, done } = await reader.read()
      if (done) break
      buffer += decoder.decode(value, { stream: true })
      const lines = buffer.split('\n')
      buffer = lines.pop() ?? ''
      for (const line of lines) {
        if (!line.trim()) continue
        const ev = JSON.parse(line) as ExecNdjsonEvent
        events.push(ev)

        if (!crossCancelChecked && ev.type === 'stdout' && ev.data.includes('RUNNING')) {
          crossCancelChecked = true

          // Cross-project cancel must be rejected with 403
          const forbiddenCancel = await fetch(`${baseUrl}/v1/exec/${execId}/cancel`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${betaToken}` },
          })
          expect(forbiddenCancel.status).toBe(403)

          // Owner project cancel succeeds
          const okCancel = await fetch(`${baseUrl}/v1/exec/${execId}/cancel`, {
            method: 'POST',
            headers: { Authorization: `Bearer ${alphaCancelToken}` },
          })
          expect(okCancel.status).toBe(200)
          expect(await okCancel.json()).toEqual({ cancelled: true, execId })
        }
      }
    }

    expect(crossCancelChecked).toBe(true)
    const exitEvent = events.find((e) => e.type === 'exit')
    expect(exitEvent).toBeDefined()
    if (exitEvent?.type === 'exit') {
      expect(exitEvent.cancelled).toBe(true)
      expect(exitEvent.exitCode).toBeNull()
    }

    // Cancelling an already finished / unknown exec returns 404
    const missingCancel = await fetch(`${baseUrl}/v1/exec/exec_does_not_exist/cancel`, {
      method: 'POST',
      headers: { Authorization: `Bearer ${alphaCancelToken}` },
    })
    expect(missingCancel.status).toBe(404)
  })

  it('scrubs host secrets end-to-end over POST /v1/exec and enforces command/network scope', async () => {
    const savedBridge = process.env.AR_BRIDGE_TOKEN
    const savedR2 = process.env.R2_SECRET_ACCESS_KEY
    process.env.AR_BRIDGE_TOKEN = 'HTTP_E2E_AR_BRIDGE_SECRET'
    process.env.R2_SECRET_ACCESS_KEY = 'HTTP_E2E_R2_SECRET'

    try {
      const token = signExecToken(
        {
          projectId: 'prj_alpha',
          workspaceRoot: 'prj_alpha',
          networkMode: 'none',
          allowedCommands: ['node'],
          ttlSec: 120,
        },
        TOKEN_SECRET,
      )

      const okRes = await fetch(`${baseUrl}/v1/exec`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          projectId: 'prj_alpha',
          command: 'node -e "process.stdout.write(JSON.stringify(process.env))"',
          env: { AR_BRIDGE_TOKEN: 'override-attempt', TZ: 'UTC' },
        }),
      })
      expect(okRes.status).toBe(200)
      const okBody = (await okRes.json()) as ExecResult
      expect(okBody.exitCode).toBe(0)
      expect(okBody.stdout).not.toContain('HTTP_E2E_AR_BRIDGE_SECRET')
      expect(okBody.stdout).not.toContain('HTTP_E2E_R2_SECRET')
      expect(okBody.stdout).not.toContain('override-attempt')

      // Network escalation rejected with 403
      const netToken = signExecToken(
        { projectId: 'prj_alpha', workspaceRoot: 'prj_alpha', networkMode: 'none', ttlSec: 120 },
        TOKEN_SECRET,
      )
      const netRes = await fetch(`${baseUrl}/v1/exec`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${netToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          projectId: 'prj_alpha',
          command: 'node -v',
          networkMode: 'egress_allowlist',
        }),
      })
      expect(netRes.status).toBe(403)
      expect(((await netRes.json()) as { code: string }).code).toBe('TOKEN_NETWORK_ESCALATION')

      // Disallowed command rejected with 403
      const cmdToken = signExecToken(
        {
          projectId: 'prj_alpha',
          workspaceRoot: 'prj_alpha',
          allowedCommands: ['python3'],
          ttlSec: 120,
        },
        TOKEN_SECRET,
      )
      const cmdRes = await fetch(`${baseUrl}/v1/exec`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${cmdToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({
          projectId: 'prj_alpha',
          command: 'node -v',
        }),
      })
      expect(cmdRes.status).toBe(403)
      expect(((await cmdRes.json()) as { code: string }).code).toBe('TOKEN_COMMAND_NOT_ALLOWED')
    } finally {
      if (savedBridge === undefined) delete process.env.AR_BRIDGE_TOKEN
      else process.env.AR_BRIDGE_TOKEN = savedBridge
      if (savedR2 === undefined) delete process.env.R2_SECRET_ACCESS_KEY
      else process.env.R2_SECRET_ACCESS_KEY = savedR2
    }
  })

  it('enforces fail-closed SANDBOXD_REQUIRE_ALLOWLIST=1 over POST /v1/exec', async () => {
    const saved = process.env.SANDBOXD_REQUIRE_ALLOWLIST
    process.env.SANDBOXD_REQUIRE_ALLOWLIST = '1'
    let strictHandle: SandboxServerHandle | null = null

    try {
      strictHandle = createSandboxServer({
        tokenSecret: TOKEN_SECRET,
        sandboxRoot,
        executor: new LocalProcessExecutor({ killGraceMs: 150 }),
      })
      const bound = await strictHandle.listen(0, '127.0.0.1')

      // /healthz advertises fail-closed allowlist posture
      const healthRes = await fetch(`${bound.baseUrl}/healthz`)
      expect(healthRes.status).toBe(200)
      const health = (await healthRes.json()) as Record<string, unknown>
      expect(health.requireAllowlist).toBe(true)

      // Token omitting allowedCommands MUST fail closed with 403 TOKEN_ALLOWLIST_REQUIRED
      const wildcardToken = signExecToken(
        { projectId: 'prj_alpha', workspaceRoot: 'prj_alpha', ttlSec: 120 },
        TOKEN_SECRET,
      )
      const deniedRes = await fetch(`${bound.baseUrl}/v1/exec`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${wildcardToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ projectId: 'prj_alpha', command: 'node -v' }),
      })
      expect(deniedRes.status).toBe(403)
      expect(((await deniedRes.json()) as { code: string }).code).toBe('TOKEN_ALLOWLIST_REQUIRED')

      // Token with explicit allowedCommands succeeds for matching command
      const scopedToken = signExecToken(
        {
          projectId: 'prj_alpha',
          workspaceRoot: 'prj_alpha',
          allowedCommands: ['node'],
          ttlSec: 120,
        },
        TOKEN_SECRET,
      )
      const allowedRes = await fetch(`${bound.baseUrl}/v1/exec`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${scopedToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify({ projectId: 'prj_alpha', command: 'node -v' }),
      })
      expect(allowedRes.status).toBe(200)
      const execOut = (await allowedRes.json()) as ExecResult
      expect(execOut.exitCode).toBe(0)
    } finally {
      if (strictHandle) await strictHandle.close()
      if (saved === undefined) delete process.env.SANDBOXD_REQUIRE_ALLOWLIST
      else process.env.SANDBOXD_REQUIRE_ALLOWLIST = saved
    }
  })
})
