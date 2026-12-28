// Sandbox execution backends:
//   1. DockerSandboxExecutor — hardened container runner (`--read-only`, `--cap-drop=ALL`,
//      `--security-opt=no-new-privileges:true`, optional `--runtime=<runtime>` e.g. `runsc`,
//      `--network none`, PID/memory/CPU limits, minimal env).
//   2. LocalProcessExecutor — confined local subprocess runner for unit/dev testing with strict
//      environment scrubbing, bounded output truncation, and hard timeout + tree kill.
import { spawn, type ChildProcess } from 'node:child_process'
import { diffWorkspaceSnapshots, snapshotWorkspace } from './confinement.ts'
import {
  buildDockerCliHostEnv,
  buildSanitizedDockerEnv,
  buildSanitizedLocalEnv,
} from './env-scrub.ts'
import {
  SandboxError,
  type ExecRequest,
  type ExecResult,
  type SandboxExecutor,
} from './types.ts'

export const DEFAULT_DOCKER_IMAGE = 'agentrouter-sandbox-base:latest'
export const DEFAULT_MEMORY_LIMIT = '2g'
export const DEFAULT_CPU_LIMIT = '2'
export const DEFAULT_PIDS_LIMIT = 128
export const DEFAULT_TMPFS_SIZE = '512m'
export const DEFAULT_CONTAINER_USER = '10001:10001'
export const DEFAULT_MAX_OUTPUT_BYTES = 256 * 1024
export const DEFAULT_TIMEOUT_MS = 120_000

const SAFE_IMAGE_REF_RE = /^[a-zA-Z0-9][a-zA-Z0-9._/:@-]{0,255}$/
const SAFE_RUNTIME_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/
const SAFE_LIMIT_RE = /^[0-9]+(?:\.[0-9]+)?[kmgKMG]?$/
const SAFE_USER_RE = /^[a-zA-Z0-9_.-]+(?::[a-zA-Z0-9_.-]+)?$/
const SAFE_NETWORK_NAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$/
const SAFE_CONTAINER_ID_RE = /[^a-zA-Z0-9_.-]/g

/**
 * Bounded byte buffer preventing unbounded memory growth from noisy commands.
 * Retains up to `maxBytes` UTF-8 bytes and flags `truncated = true` once exceeded.
 */
export class BoundedOutputBuffer {
  private readonly chunks: Buffer[] = []
  private readonly maxBytes: number
  private usedBytes = 0
  private _truncated = false

  constructor(maxBytes: number) {
    this.maxBytes = Math.max(0, Math.floor(maxBytes))
  }

  get truncated(): boolean {
    return this._truncated
  }

  get byteLength(): number {
    return this.usedBytes
  }

  /**
   * Append raw bytes. Returns the retained string slice (empty string once saturated).
   */
  append(chunk: Buffer | string): string {
    const buf = typeof chunk === 'string' ? Buffer.from(chunk, 'utf8') : chunk
    if (buf.byteLength === 0) return ''

    if (this.usedBytes >= this.maxBytes) {
      this._truncated = true
      return ''
    }

    const remaining = this.maxBytes - this.usedBytes
    if (buf.byteLength <= remaining) {
      this.chunks.push(buf)
      this.usedBytes += buf.byteLength
      return buf.toString('utf8')
    }

    const slice = buf.subarray(0, remaining)
    this.chunks.push(slice)
    this.usedBytes += slice.byteLength
    this._truncated = true
    return slice.toString('utf8')
  }

  toString(): string {
    if (this.chunks.length === 0) return ''
    return Buffer.concat(this.chunks, this.usedBytes).toString('utf8')
  }
}

export interface DockerSandboxExecutorOptions {
  dockerBin?: string
  image?: string
  /** Optional OCI container runtime (e.g. `runsc` for gVisor). Omitted when unset/empty. */
  runtime?: string
  memoryLimit?: string
  cpuLimit?: string
  pidsLimit?: number
  tmpfsSize?: string
  user?: string
  egressNetworkName?: string
  shell?: string
  killGraceMs?: number
  extraAllowedEnvKeys?: readonly string[]
  /** Optional custom spawn function for deterministic unit testing. */
  spawnFn?: typeof spawn
}

export interface BuiltDockerRunSpec {
  containerName: string
  args: string[]
  sanitizedEnv: Record<string, string>
}

/**
 * Build hardened `docker run` CLI arguments for a single sandbox execution.
 * Exported as a pure function so security flags can be audited and unit-tested directly.
 */
export function buildDockerRunArgs(
  req: Pick<
    ExecRequest,
    'execId' | 'workspaceRoot' | 'containerRelCwd' | 'command' | 'networkMode' | 'env'
  >,
  options?: DockerSandboxExecutorOptions,
): BuiltDockerRunSpec {
  const image = (options?.image ?? DEFAULT_DOCKER_IMAGE).trim()
  if (!SAFE_IMAGE_REF_RE.test(image)) {
    throw new SandboxError('INVALID_DOCKER_IMAGE', `Invalid Docker image reference: ${JSON.stringify(image)}`, 500)
  }

  const runtime = options?.runtime?.trim() ?? ''
  if (runtime && !SAFE_RUNTIME_NAME_RE.test(runtime)) {
    throw new SandboxError(
      'INVALID_DOCKER_RUNTIME',
      `Invalid Docker runtime name: ${JSON.stringify(runtime)}`,
      500,
    )
  }

  const memoryLimit = (options?.memoryLimit ?? DEFAULT_MEMORY_LIMIT).trim()
  if (!SAFE_LIMIT_RE.test(memoryLimit)) {
    throw new SandboxError('INVALID_RESOURCE_LIMIT', `Invalid memoryLimit: ${JSON.stringify(memoryLimit)}`, 500)
  }

  const cpuLimit = (options?.cpuLimit ?? DEFAULT_CPU_LIMIT).trim()
  if (!SAFE_LIMIT_RE.test(cpuLimit)) {
    throw new SandboxError('INVALID_RESOURCE_LIMIT', `Invalid cpuLimit: ${JSON.stringify(cpuLimit)}`, 500)
  }

  const pidsLimit = Math.floor(options?.pidsLimit ?? DEFAULT_PIDS_LIMIT)
  if (!Number.isFinite(pidsLimit) || pidsLimit < 8 || pidsLimit > 4096) {
    throw new SandboxError('INVALID_RESOURCE_LIMIT', `Invalid pidsLimit: ${String(options?.pidsLimit)}`, 500)
  }

  const tmpfsSize = (options?.tmpfsSize ?? DEFAULT_TMPFS_SIZE).trim()
  if (!SAFE_LIMIT_RE.test(tmpfsSize)) {
    throw new SandboxError('INVALID_RESOURCE_LIMIT', `Invalid tmpfsSize: ${JSON.stringify(tmpfsSize)}`, 500)
  }

  const user = (options?.user ?? DEFAULT_CONTAINER_USER).trim()
  if (!SAFE_USER_RE.test(user)) {
    throw new SandboxError('INVALID_CONTAINER_USER', `Invalid container user: ${JSON.stringify(user)}`, 500)
  }

  let effectiveNetwork = 'none'
  if (req.networkMode === 'egress_allowlist') {
    const netName = options?.egressNetworkName?.trim()
    if (!netName || !SAFE_NETWORK_NAME_RE.test(netName)) {
      throw new SandboxError(
        'EGRESS_NETWORK_NOT_CONFIGURED',
        'egress_allowlist network mode was requested but no valid egressNetworkName is configured (fail closed).',
        403,
      )
    }
    effectiveNetwork = netName
  }

  const safeId = req.execId.replace(SAFE_CONTAINER_ID_RE, '_').slice(0, 48) || 'exec'
  const containerName = `ar-sbx-${safeId}`

  const cleanRelCwd = req.containerRelCwd.replace(/^\/+|\/+$/g, '')
  if (cleanRelCwd.includes('..') || cleanRelCwd.includes('\0')) {
    throw new SandboxError('PATH_TRAVERSAL_REJECTED', `Unsafe container working directory: ${cleanRelCwd}`, 403)
  }
  const containerWorkdir = cleanRelCwd ? `/workspace/${cleanRelCwd}` : '/workspace'

  const sanitizedEnv = buildSanitizedDockerEnv(req.env, options?.extraAllowedEnvKeys)
  const envArgs: string[] = []
  for (const [k, v] of Object.entries(sanitizedEnv)) {
    envArgs.push('-e', `${k}=${v}`)
  }

  const shell = options?.shell ?? 'bash'
  const args = [
    'run',
    '--rm',
    '--init',
    ...(runtime ? [`--runtime=${runtime}`] : []),
    '--name',
    containerName,
    '--read-only',
    '--cap-drop=ALL',
    '--security-opt=no-new-privileges:true',
    '--user',
    user,
    '--pids-limit',
    String(pidsLimit),
    '--memory',
    memoryLimit,
    '--memory-swap',
    memoryLimit,
    '--cpus',
    cpuLimit,
    '--tmpfs',
    `/tmp:rw,nosuid,nodev,size=${tmpfsSize}`,
    '--network',
    effectiveNetwork,
    '-v',
    `${req.workspaceRoot}:/workspace:rw`,
    '-w',
    containerWorkdir,
    ...envArgs,
    image,
    shell,
    '-lc',
    req.command,
  ]

  return { containerName, args, sanitizedEnv }
}

interface ActiveRun {
  terminate: (reason: 'timeout' | 'cancel') => void
}

function forceKillProcessTree(child: ChildProcess, spawnImpl: typeof spawn): void {
  const pid = child.pid
  if (!pid) {
    try {
      child.kill('SIGKILL')
    } catch {
      // already exited
    }
    return
  }

  if (process.platform === 'win32') {
    // Run `taskkill /T /F` BEFORE calling child.kill('SIGKILL') so the parent shell PID
    // still exists when Windows enumerates its child process tree.
    let taskkillLaunched = false
    try {
      const killer = spawnImpl('taskkill', ['/pid', String(pid), '/T', '/F'], {
        stdio: 'ignore',
        windowsHide: true,
      })
      taskkillLaunched = true
      killer.once('error', () => {
        try {
          child.kill('SIGKILL')
        } catch {
          // already exited
        }
      })
      killer.once('close', () => {
        try {
          if (child.exitCode === null && child.signalCode === null) {
            child.kill('SIGKILL')
          }
        } catch {
          // already exited
        }
      })
      killer.unref()
    } catch {
      taskkillLaunched = false
    }
    if (!taskkillLaunched) {
      try {
        child.kill('SIGKILL')
      } catch {
        // already exited
      }
    }
    return
  }

  try {
    process.kill(-pid, 'SIGKILL')
  } catch {
    try {
      child.kill('SIGKILL')
    } catch {
      // already exited
    }
  }
}

function softTerminateProcessTree(child: ChildProcess): void {
  const pid = child.pid
  if (!pid) return
  if (process.platform !== 'win32') {
    try {
      process.kill(-pid, 'SIGTERM')
      return
    } catch {
      // fallback to direct kill
    }
  }
  try {
    child.kill('SIGTERM')
  } catch {
    // already exited
  }
}

/**
 * Production Linux/Docker container execution backend.
 */
export class DockerSandboxExecutor implements SandboxExecutor {
  readonly backend = 'docker' as const
  private readonly options: DockerSandboxExecutorOptions
  private readonly dockerBin: string
  private readonly killGraceMs: number
  private readonly spawnFn: typeof spawn
  private readonly active = new Map<string, ActiveRun>()

  constructor(options?: DockerSandboxExecutorOptions) {
    this.options = options ?? {}
    this.dockerBin = options?.dockerBin ?? 'docker'
    this.killGraceMs = options?.killGraceMs ?? 1500
    this.spawnFn = options?.spawnFn ?? spawn
  }

  activeExecIds(): string[] {
    return [...this.active.keys()]
  }

  async cancel(execId: string): Promise<boolean> {
    const run = this.active.get(execId)
    if (!run) return false
    run.terminate('cancel')
    return true
  }

  async execute(req: ExecRequest): Promise<ExecResult> {
    const { containerName, args } = buildDockerRunArgs(req, this.options)
    const startedAt = Date.now()
    const beforeSnapshot = await snapshotWorkspace(req.workspaceRoot)

    const stdoutBuf = new BoundedOutputBuffer(req.maxOutputBytes)
    const stderrBuf = new BoundedOutputBuffer(req.maxOutputBytes)

    let timedOut = false
    let cancelled = false
    let terminating = false
    let killTimer: ReturnType<typeof setTimeout> | null = null

    const child = this.spawnFn(this.dockerBin, args, {
      cwd: req.workspaceRoot,
      env: buildDockerCliHostEnv(process.env),
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
      windowsHide: true,
    })

    const forceRemoveContainer = () => {
      try {
        const rm = this.spawnFn(this.dockerBin, ['rm', '-f', containerName], {
          env: buildDockerCliHostEnv(process.env),
          stdio: 'ignore',
          windowsHide: true,
        })
        rm.unref()
      } catch {
        // best-effort container cleanup
      }
    }

    const terminate = (reason: 'timeout' | 'cancel') => {
      if (reason === 'timeout') timedOut = true
      if (reason === 'cancel') cancelled = true
      if (terminating) return
      terminating = true

      softTerminateProcessTree(child)
      forceRemoveContainer()

      killTimer = setTimeout(() => {
        forceKillProcessTree(child, this.spawnFn)
      }, this.killGraceMs)
      killTimer.unref()
    }

    this.active.set(req.execId, { terminate })

    const timeoutHandle = setTimeout(() => {
      terminate('timeout')
    }, Math.max(1, req.timeoutMs))
    timeoutHandle.unref()

    child.stdout?.on('data', (chunk: Buffer) => {
      const emitted = stdoutBuf.append(chunk)
      if (emitted && req.onChunk) {
        req.onChunk({ stream: 'stdout', data: emitted })
      }
    })

    child.stderr?.on('data', (chunk: Buffer) => {
      const emitted = stderrBuf.append(chunk)
      if (emitted && req.onChunk) {
        req.onChunk({ stream: 'stderr', data: emitted })
      }
    })

    const { exitCode, signal } = await new Promise<{
      exitCode: number | null
      signal: NodeJS.Signals | null
    }>((resolve, reject) => {
      let settled = false
      const finish = (code: number | null, sig: NodeJS.Signals | null) => {
        if (settled) return
        settled = true
        clearTimeout(timeoutHandle)
        if (killTimer) clearTimeout(killTimer)
        this.active.delete(req.execId)
        resolve({ exitCode: code, signal: sig })
      }

      child.once('error', (err) => {
        if (settled) return
        settled = true
        clearTimeout(timeoutHandle)
        if (killTimer) clearTimeout(killTimer)
        this.active.delete(req.execId)
        reject(new SandboxError('DOCKER_SPAWN_FAILED', `Failed to launch docker: ${err.message}`, 500))
      })

      child.once('close', (code, sig) => finish(code, sig))
    })

    const afterSnapshot = await snapshotWorkspace(req.workspaceRoot)
    const artifactsDiff = diffWorkspaceSnapshots(beforeSnapshot, afterSnapshot)

    return {
      execId: req.execId,
      exitCode: timedOut || cancelled ? null : exitCode,
      signal,
      timedOut,
      cancelled,
      truncated: stdoutBuf.truncated || stderrBuf.truncated,
      stdout: stdoutBuf.toString(),
      stderr: stderrBuf.toString(),
      durationMs: Date.now() - startedAt,
      artifactsDiff,
    }
  }
}

export interface LocalProcessExecutorOptions {
  /** Override shell executable (default: `/bin/sh` on Unix, `ComSpec` / `cmd.exe` on Windows). */
  shell?: string
  /** Override shell flag arguments preceding command (default: `['-c']` on Unix, `['/d', '/s', '/c']` on Windows). */
  shellArgs?: readonly string[]
  killGraceMs?: number
  extraAllowedEnvKeys?: readonly string[]
}

/**
 * Controlled local subprocess execution backend for unit/dev testing and local runner mode.
 * Always executes with scrubbed minimal environment (zero host secrets), bounded output buffers,
 * and hard timeout + process-tree SIGKILL cleanup.
 */
export class LocalProcessExecutor implements SandboxExecutor {
  readonly backend = 'local' as const
  private readonly options: LocalProcessExecutorOptions
  private readonly killGraceMs: number
  private readonly active = new Map<string, ActiveRun>()

  constructor(options?: LocalProcessExecutorOptions) {
    this.options = options ?? {}
    this.killGraceMs = options?.killGraceMs ?? 300
  }

  activeExecIds(): string[] {
    return [...this.active.keys()]
  }

  async cancel(execId: string): Promise<boolean> {
    const run = this.active.get(execId)
    if (!run) return false
    run.terminate('cancel')
    return true
  }

  async execute(req: ExecRequest): Promise<ExecResult> {
    const startedAt = Date.now()
    const beforeSnapshot = await snapshotWorkspace(req.workspaceRoot)

    const env = buildSanitizedLocalEnv(req.workspaceRoot, req.env, this.options.extraAllowedEnvKeys)
    const isWin = process.platform === 'win32'

    const stdoutBuf = new BoundedOutputBuffer(req.maxOutputBytes)
    const stderrBuf = new BoundedOutputBuffer(req.maxOutputBytes)

    let timedOut = false
    let cancelled = false
    let terminating = false
    let killTimer: ReturnType<typeof setTimeout> | null = null

    const child =
      this.options.shell && this.options.shellArgs
        ? spawn(this.options.shell, [...this.options.shellArgs, req.command], {
            cwd: req.cwd,
            env,
            stdio: ['ignore', 'pipe', 'pipe'],
            detached: !isWin,
            windowsHide: true,
          })
        : spawn(req.command, [], {
            cwd: req.cwd,
            env,
            shell: this.options.shell ?? (isWin ? env.ComSpec || 'cmd.exe' : '/bin/sh'),
            stdio: ['ignore', 'pipe', 'pipe'],
            detached: !isWin,
            windowsHide: true,
          })

    const terminate = (reason: 'timeout' | 'cancel') => {
      if (reason === 'timeout') timedOut = true
      if (reason === 'cancel') cancelled = true
      if (terminating) return
      terminating = true

      if (isWin) {
        forceKillProcessTree(child, spawn)
        return
      }

      softTerminateProcessTree(child)
      killTimer = setTimeout(() => {
        forceKillProcessTree(child, spawn)
      }, this.killGraceMs)
      killTimer.unref()
    }

    this.active.set(req.execId, { terminate })

    const timeoutHandle = setTimeout(() => {
      terminate('timeout')
    }, Math.max(1, req.timeoutMs))
    timeoutHandle.unref()

    child.stdout?.on('data', (chunk: Buffer) => {
      const emitted = stdoutBuf.append(chunk)
      if (emitted && req.onChunk) {
        req.onChunk({ stream: 'stdout', data: emitted })
      }
    })

    child.stderr?.on('data', (chunk: Buffer) => {
      const emitted = stderrBuf.append(chunk)
      if (emitted && req.onChunk) {
        req.onChunk({ stream: 'stderr', data: emitted })
      }
    })

    const { exitCode, signal } = await new Promise<{
      exitCode: number | null
      signal: NodeJS.Signals | null
    }>((resolve, reject) => {
      let settled = false
      const finish = (code: number | null, sig: NodeJS.Signals | null) => {
        if (settled) return
        settled = true
        clearTimeout(timeoutHandle)
        if (killTimer) clearTimeout(killTimer)
        this.active.delete(req.execId)
        resolve({ exitCode: code, signal: sig })
      }

      child.once('error', (err) => {
        if (settled) return
        settled = true
        clearTimeout(timeoutHandle)
        if (killTimer) clearTimeout(killTimer)
        this.active.delete(req.execId)
        reject(new SandboxError('LOCAL_SPAWN_FAILED', `Failed to spawn sandbox process: ${err.message}`, 500))
      })

      child.once('close', (code, sig) => finish(code, sig))
    })

    const afterSnapshot = await snapshotWorkspace(req.workspaceRoot)
    const artifactsDiff = diffWorkspaceSnapshots(beforeSnapshot, afterSnapshot)

    return {
      execId: req.execId,
      exitCode: timedOut || cancelled ? null : exitCode,
      signal,
      timedOut,
      cancelled,
      truncated: stdoutBuf.truncated || stderrBuf.truncated,
      stdout: stdoutBuf.toString(),
      stderr: stderrBuf.toString(),
      durationMs: Date.now() - startedAt,
      artifactsDiff,
    }
  }
}
