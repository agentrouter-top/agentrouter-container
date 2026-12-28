import { spawn, type ChildProcess } from 'node:child_process'
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import {
  buildSanitizedDockerEnv,
  buildSanitizedLocalEnv,
  isSensitiveEnvKey,
  scrubHostEnv,
} from '../src/env-scrub.ts'
import {
  BoundedOutputBuffer,
  DockerSandboxExecutor,
  LocalProcessExecutor,
  buildDockerRunArgs,
} from '../src/executor.ts'
import { SandboxError } from '../src/types.ts'

describe('Environment Scrubbing & Secret Isolation', () => {
  it('identifies and strips AR_*, *_TOKEN, *_KEY, *_SECRET, AWS_*, R2_* variables', () => {
    const dirtyEnv = {
      PATH: '/usr/bin:/bin',
      LANG: 'C.UTF-8',
      AR_BRIDGE_TOKEN: 'ar-secret-bridge-token',
      AR_API_URL: 'https://internal.local',
      R2_SECRET_ACCESS_KEY: 'r2-secret-value',
      R2_ACCESS_KEY_ID: 'r2-key-id',
      AWS_ACCESS_KEY_ID: 'AKIAEXAMPLE',
      AWS_SECRET_ACCESS_KEY: 'aws-secret-value',
      OPENAI_API_KEY: 'sk-openai-test',
      GITHUB_TOKEN: 'ghp_secret',
      CUSTOM_WEBHOOK_SECRET: 'whsec_123',
      DATABASE_URL: 'postgres://user:pass@db/prod',
      SANDBOXD_TOKEN_SECRET: 'daemon-hmac-secret',
    }

    expect(isSensitiveEnvKey('AR_BRIDGE_TOKEN')).toBe(true)
    expect(isSensitiveEnvKey('R2_SECRET_ACCESS_KEY')).toBe(true)
    expect(isSensitiveEnvKey('AWS_SESSION_TOKEN')).toBe(true)
    expect(isSensitiveEnvKey('LANG')).toBe(false)

    const scrubbed = scrubHostEnv(dirtyEnv)
    expect(scrubbed).toEqual({ PATH: '/usr/bin:/bin', LANG: 'C.UTF-8' })

    const dockerEnv = buildSanitizedDockerEnv({
      LANG: 'en_US.UTF-8',
      TZ: 'UTC',
      AR_BRIDGE_TOKEN: 'attempt-inject',
      R2_SECRET_ACCESS_KEY: 'attempt-inject',
      MY_ARBITRARY_VAR: 'not-allowlisted',
    })
    expect(dockerEnv.LANG).toBe('en_US.UTF-8')
    expect(dockerEnv.TZ).toBe('UTC')
    expect(dockerEnv.AR_BRIDGE_TOKEN).toBeUndefined()
    expect(dockerEnv.R2_SECRET_ACCESS_KEY).toBeUndefined()
    expect(dockerEnv.MY_ARBITRARY_VAR).toBeUndefined()
  })

  it('never leaks parent process secret env vars into LocalProcessExecutor child process', async () => {
    const tempDir = await mkdtemp(path.join(os.tmpdir(), 'ar-sbx-env-'))
    const savedEnv = {
      AR_BRIDGE_TOKEN: process.env.AR_BRIDGE_TOKEN,
      R2_SECRET_ACCESS_KEY: process.env.R2_SECRET_ACCESS_KEY,
      AWS_SECRET_ACCESS_KEY: process.env.AWS_SECRET_ACCESS_KEY,
      OPENAI_API_KEY: process.env.OPENAI_API_KEY,
    }

    process.env.AR_BRIDGE_TOKEN = 'LEAK_CHECK_AR_BRIDGE_TOKEN_999'
    process.env.R2_SECRET_ACCESS_KEY = 'LEAK_CHECK_R2_SECRET_999'
    process.env.AWS_SECRET_ACCESS_KEY = 'LEAK_CHECK_AWS_SECRET_999'
    process.env.OPENAI_API_KEY = 'LEAK_CHECK_OPENAI_KEY_999'

    try {
      const executor = new LocalProcessExecutor()
      const res = await executor.execute({
        execId: 'exec_env_check',
        projectId: 'prj_env',
        workspaceRoot: tempDir,
        cwd: tempDir,
        containerRelCwd: '',
        command: 'node -e "process.stdout.write(JSON.stringify(process.env))"',
        timeoutMs: 10_000,
        maxOutputBytes: 64 * 1024,
        networkMode: 'none',
        env: {
          TZ: 'UTC',
          AR_BRIDGE_TOKEN: 'INJECTED_SHOULD_BE_STRIPPED',
          R2_SECRET_ACCESS_KEY: 'INJECTED_SHOULD_BE_STRIPPED',
        },
      })

      expect(res.exitCode).toBe(0)
      expect(res.timedOut).toBe(false)
      const childEnv = JSON.parse(res.stdout) as Record<string, string>
      expect(childEnv.AR_BRIDGE_TOKEN).toBeUndefined()
      expect(childEnv.R2_SECRET_ACCESS_KEY).toBeUndefined()
      expect(childEnv.AWS_SECRET_ACCESS_KEY).toBeUndefined()
      expect(childEnv.OPENAI_API_KEY).toBeUndefined()
      expect(res.stdout).not.toContain('LEAK_CHECK_')
      expect(res.stdout).not.toContain('INJECTED_SHOULD_BE_STRIPPED')
      expect(childEnv.TZ).toBe('UTC')
      expect(childEnv.LANG).toBe('C.UTF-8')

      // Verify buildSanitizedLocalEnv directly as well
      const localEnv = buildSanitizedLocalEnv(tempDir, { AR_SECRET: 'nope', NODE_ENV: 'test' })
      expect(localEnv.AR_SECRET).toBeUndefined()
      expect(localEnv.NODE_ENV).toBe('test')
    } finally {
      for (const [k, v] of Object.entries(savedEnv)) {
        if (v === undefined) delete process.env[k]
        else process.env[k] = v
      }
      await rm(tempDir, { recursive: true, force: true })
    }
  })
})

describe('DockerSandboxExecutor Arg Builder Hardening', () => {
  it('builds hardened docker run args with all required security & cgroup flags', () => {
    const spec = buildDockerRunArgs(
      {
        execId: 'exec_abc123',
        workspaceRoot: '/var/lib/ar-sandbox/workspaces/prj_demo',
        containerRelCwd: 'working',
        command: 'python3 build.py',
        networkMode: 'none',
        env: {
          TZ: 'Asia/Shanghai',
          AR_BRIDGE_TOKEN: 'must-not-appear',
          R2_SECRET_ACCESS_KEY: 'must-not-appear',
        },
      },
      {
        image: 'ghcr.io/agentrouter/sandbox-base:v1',
        memoryLimit: '2g',
        cpuLimit: '2',
        pidsLimit: 128,
        tmpfsSize: '512m',
        user: '10001:10001',
      },
    )

    const { args, containerName } = spec
    expect(containerName).toBe('ar-sbx-exec_abc123')
    expect(args[0]).toBe('run')
    expect(args).toContain('--rm')
    expect(args).toContain('--init')
    expect(args).toContain('--read-only')
    expect(args).toContain('--cap-drop=ALL')
    expect(args).toContain('--security-opt=no-new-privileges:true')
    expect(args.some((a) => a.startsWith('--runtime'))).toBe(false)

    // Check paired flags in exact sequence
    const expectFlagPair = (flag: string, value: string) => {
      const idx = args.indexOf(flag)
      expect(idx, `Missing Docker flag ${flag}`).toBeGreaterThan(-1)
      expect(args[idx + 1]).toBe(value)
    }

    expectFlagPair('--user', '10001:10001')
    expectFlagPair('--pids-limit', '128')
    expectFlagPair('--memory', '2g')
    expectFlagPair('--memory-swap', '2g')
    expectFlagPair('--cpus', '2')
    expectFlagPair('--network', 'none')
    expectFlagPair('--tmpfs', '/tmp:rw,nosuid,nodev,size=512m')
    expectFlagPair('-v', '/var/lib/ar-sandbox/workspaces/prj_demo:/workspace:rw')
    expectFlagPair('-w', '/workspace/working')

    // Ensure minimal sanitized env only (no host passthrough, no secrets)
    const joined = args.join(' ')
    expect(joined).toContain('-e PATH=')
    expect(joined).toContain('-e HOME=/tmp')
    expect(joined).toContain('-e LANG=C.UTF-8')
    expect(joined).toContain('-e TZ=Asia/Shanghai')
    expect(joined).not.toContain('AR_BRIDGE_TOKEN')
    expect(joined).not.toContain('R2_SECRET_ACCESS_KEY')
    expect(joined).not.toContain('must-not-appear')

    // Trailing image + shell command
    expect(args.slice(-4)).toEqual([
      'ghcr.io/agentrouter/sandbox-base:v1',
      'bash',
      '-lc',
      'python3 build.py',
    ])
  })

  it('supports optional configurable Docker runtime (e.g. runsc for gVisor) and rejects unsafe runtime names', () => {
    const withRunsc = buildDockerRunArgs(
      {
        execId: 'exec_gvisor',
        workspaceRoot: '/var/lib/ar-sandbox/workspaces/prj_demo',
        containerRelCwd: '',
        command: 'node -v',
        networkMode: 'none',
      },
      { runtime: 'runsc' },
    )
    expect(withRunsc.args).toContain('--runtime=runsc')
    expect(withRunsc.args).toContain('--cap-drop=ALL')
    expect(withRunsc.args).toContain('--security-opt=no-new-privileges:true')

    // Blank / whitespace-only runtime defaults cleanly to omitting --runtime
    const withBlank = buildDockerRunArgs(
      {
        execId: 'exec_default_rt',
        workspaceRoot: '/var/lib/ar-sandbox/workspaces/prj_demo',
        containerRelCwd: '',
        command: 'node -v',
        networkMode: 'none',
      },
      { runtime: '   ' },
    )
    expect(withBlank.args.some((a) => a.startsWith('--runtime'))).toBe(false)

    // Flag-injection or invalid runtime name fails closed
    for (const badRuntime of ['runsc --privileged', '../bad', 'runsc;id', '-bad']) {
      try {
        buildDockerRunArgs(
          {
            execId: 'exec_bad_rt',
            workspaceRoot: '/var/lib/ar-sandbox/workspaces/prj_demo',
            containerRelCwd: '',
            command: 'node -v',
            networkMode: 'none',
          },
          { runtime: badRuntime },
        )
        expect.fail(`Expected INVALID_DOCKER_RUNTIME for ${badRuntime}`)
      } catch (err) {
        expect(err).toBeInstanceOf(SandboxError)
        expect((err as SandboxError).code).toBe('INVALID_DOCKER_RUNTIME')
        expect((err as SandboxError).statusCode).toBe(500)
      }
    }
  })

  it('fails closed when egress_allowlist is requested without configured egressNetworkName', () => {
    expect(() =>
      buildDockerRunArgs({
        execId: 'exec_net_fail',
        workspaceRoot: '/var/lib/ar-sandbox/workspaces/prj_1',
        containerRelCwd: '',
        command: 'echo hi',
        networkMode: 'egress_allowlist',
      }),
    ).toThrow(SandboxError)

    const withNet = buildDockerRunArgs(
      {
        execId: 'exec_net_ok',
        workspaceRoot: '/var/lib/ar-sandbox/workspaces/prj_1',
        containerRelCwd: '',
        command: 'echo hi',
        networkMode: 'egress_allowlist',
      },
      { egressNetworkName: 'ar-egress-proxy' },
    )
    const netIdx = withNet.args.indexOf('--network')
    expect(withNet.args[netIdx + 1]).toBe('ar-egress-proxy')
  })

  it('invokes docker rm -f cleanup on timeout via DockerSandboxExecutor', async () => {
    const tempDir = await mkdtemp(path.join(os.tmpdir(), 'ar-sbx-docker-'))
    const calls: Array<{ bin: string; args: string[] }> = []

    const fakeSpawn = ((bin: string, args: readonly string[] = []) => {
      calls.push({ bin, args: [...args] })
      if (args[0] === 'run') {
        return spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], {
          stdio: ['ignore', 'pipe', 'pipe'],
          windowsHide: true,
        })
      }
      // `docker rm -f <container>` or `taskkill`
      return spawn(process.execPath, ['-e', 'process.exit(0)'], {
        stdio: 'ignore',
        windowsHide: true,
      }) as ChildProcess
    }) as unknown as typeof spawn

    try {
      const executor = new DockerSandboxExecutor({
        dockerBin: 'docker',
        killGraceMs: 100,
        spawnFn: fakeSpawn,
      })
      const res = await executor.execute({
        execId: 'exec_docker_timeout',
        projectId: 'prj_docker',
        workspaceRoot: tempDir,
        cwd: tempDir,
        containerRelCwd: '',
        command: 'sleep 30',
        timeoutMs: 200,
        maxOutputBytes: 4096,
        networkMode: 'none',
      })

      expect(res.timedOut).toBe(true)
      expect(res.exitCode).toBeNull()
      expect(calls[0]?.bin).toBe('docker')
      expect(calls[0]?.args).toContain('--cap-drop=ALL')
      expect(calls[0]?.args).toContain('--read-only')
      expect(calls[0]?.args).toContain('--security-opt=no-new-privileges:true')
      expect(
        calls.some(
          (c) =>
            c.bin === 'docker' &&
            c.args[0] === 'rm' &&
            c.args[1] === '-f' &&
            c.args[2] === 'ar-sbx-exec_docker_timeout',
        ),
      ).toBe(true)
    } finally {
      await rm(tempDir, { recursive: true, force: true })
    }
  })
})

describe('LocalProcessExecutor Timeout, Truncation, Cancel & Diff', () => {
  let workspaceRoot: string
  let executor: LocalProcessExecutor

  beforeEach(async () => {
    workspaceRoot = await mkdtemp(path.join(os.tmpdir(), 'ar-sbx-exec-'))
    await mkdir(path.join(workspaceRoot, 'working'), { recursive: true })
    executor = new LocalProcessExecutor({ killGraceMs: 150 })
  })

  afterEach(async () => {
    await rm(workspaceRoot, { recursive: true, force: true })
  })

  it('enforces bounded output truncation on noisy stdout', async () => {
    const buf = new BoundedOutputBuffer(10)
    expect(buf.append('123456')).toBe('123456')
    expect(buf.truncated).toBe(false)
    expect(buf.append('7890ABCD')).toBe('7890')
    expect(buf.truncated).toBe(true)
    expect(buf.append('more')).toBe('')
    expect(buf.toString()).toBe('1234567890')

    const res = await executor.execute({
      execId: 'exec_trunc',
      projectId: 'prj_trunc',
      workspaceRoot,
      cwd: workspaceRoot,
      containerRelCwd: '',
      command: 'node -e "process.stdout.write(\'A\'.repeat(40000))"',
      timeoutMs: 10_000,
      maxOutputBytes: 512,
      networkMode: 'none',
    })

    expect(res.exitCode).toBe(0)
    expect(res.truncated).toBe(true)
    expect(Buffer.byteLength(res.stdout, 'utf8')).toBeLessThanOrEqual(512)
    expect(res.stdout.length).toBe(512)
  })

  it('enforces hard timeout and terminates runaway processes', async () => {
    const res = await executor.execute({
      execId: 'exec_timeout',
      projectId: 'prj_timeout',
      workspaceRoot,
      cwd: workspaceRoot,
      containerRelCwd: '',
      command: 'node -e "setTimeout(() => console.log(\'late\'), 30000)"',
      timeoutMs: 250,
      maxOutputBytes: 16 * 1024,
      networkMode: 'none',
    })

    expect(res.timedOut).toBe(true)
    expect(res.cancelled).toBe(false)
    expect(res.exitCode).toBeNull()
    expect(res.durationMs).toBeLessThan(8000)
    expect(executor.activeExecIds()).toEqual([])
  })

  it('cancels an active execution cleanly', async () => {
    let sawStarted = false
    const execPromise = executor.execute({
      execId: 'exec_cancel_me',
      projectId: 'prj_cancel',
      workspaceRoot,
      cwd: workspaceRoot,
      containerRelCwd: '',
      command: 'node -e "console.log(\'READY\'); setTimeout(() => {}, 30000)"',
      timeoutMs: 15_000,
      maxOutputBytes: 16 * 1024,
      networkMode: 'none',
      onChunk: (chunk) => {
        if (chunk.data.includes('READY') && !sawStarted) {
          sawStarted = true
          void executor.cancel('exec_cancel_me')
        }
      },
    })

    const res = await execPromise
    expect(sawStarted).toBe(true)
    expect(res.cancelled).toBe(true)
    expect(res.timedOut).toBe(false)
    expect(res.exitCode).toBeNull()
    expect(executor.activeExecIds()).toEqual([])
  })

  it('reports artifactsDiff when command creates, modifies, and deletes files', async () => {
    const existing = path.join(workspaceRoot, 'working', 'note.txt')
    const removable = path.join(workspaceRoot, 'working', 'old.txt')
    await writeFile(existing, 'v1', 'utf8')
    await writeFile(removable, 'bye', 'utf8')

    const res = await executor.execute({
      execId: 'exec_diff',
      projectId: 'prj_diff',
      workspaceRoot,
      cwd: path.join(workspaceRoot, 'working'),
      containerRelCwd: 'working',
      command:
        'node -e "const fs=require(\'fs\'); fs.writeFileSync(\'note.txt\',\'v2\'); fs.writeFileSync(\'out.txt\',\'hello\'); fs.unlinkSync(\'old.txt\');"',
      timeoutMs: 10_000,
      maxOutputBytes: 16 * 1024,
      networkMode: 'none',
    })

    expect(res.exitCode).toBe(0)
    expect(res.artifactsDiff).toEqual({
      created: ['working/out.txt'],
      modified: ['working/note.txt'],
      deleted: ['working/old.txt'],
    })
  })
})
