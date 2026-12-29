// Bounded `shell: false` child_process runner + native HTTP health & TLS expiry probes.
import { execFile as nodeExecFile } from 'node:child_process'
import tls from 'node:tls'
import {
  assertSafeHost,
  assertSafeHttpHealthUrl,
  assertSafePort,
  clampUtf8Bytes,
  isIpAddress,
  redactOpsSecrets,
} from './safety-and-redaction.ts'

export const DEFAULT_MAX_OUTPUT_BYTES = 64 * 1024
export const DEFAULT_EXEC_TIMEOUT_MS = 15_000

export interface ExecFileBoundedResult {
  exitCode: number
  stdout: string
  stderr: string
  truncated: boolean
  timedOut: boolean
  durationMs: number
}

export type ExecFileFn = (
  file: string,
  args: readonly string[],
  options: {
    cwd?: string
    env?: NodeJS.ProcessEnv
    timeoutMs: number
    maxOutputBytes: number
    signal?: AbortSignal
  },
) => Promise<{ exitCode: number; stdout: string; stderr: string; timedOut?: boolean }>

export interface ExecFileBoundedOptions {
  cwd?: string
  env?: NodeJS.ProcessEnv
  timeoutMs?: number
  maxOutputBytes?: number
  signal?: AbortSignal
  extraSecrets?: readonly string[]
  execFileFn?: ExecFileFn
}

function defaultExecFileFn(
  file: string,
  args: readonly string[],
  options: {
    cwd?: string
    env?: NodeJS.ProcessEnv
    timeoutMs: number
    maxOutputBytes: number
    signal?: AbortSignal
  },
): Promise<{ exitCode: number; stdout: string; stderr: string; timedOut?: boolean }> {
  return new Promise((resolve, reject) => {
    const timeoutSignal = AbortSignal.timeout(options.timeoutMs)
    const signal = options.signal ? AbortSignal.any([options.signal, timeoutSignal]) : timeoutSignal
    nodeExecFile(
      file,
      [...args],
      {
        cwd: options.cwd,
        env: options.env,
        shell: false,
        windowsHide: true,
        timeout: options.timeoutMs,
        maxBuffer: Math.max(options.maxOutputBytes * 2, 128 * 1024),
        encoding: 'utf8',
        signal,
      },
      (err, stdout, stderr) => {
        const outStr = typeof stdout === 'string' ? stdout : String(stdout ?? '')
        const errStr = typeof stderr === 'string' ? stderr : String(stderr ?? '')
        if (!err) {
          resolve({ exitCode: 0, stdout: outStr, stderr: errStr, timedOut: false })
          return
        }
        const e = err as NodeJS.ErrnoException & { killed?: boolean; code?: number | string }
        if (e.code === 'ENOENT') {
          reject(err)
          return
        }
        const timedOut = e.name === 'AbortError' || e.killed === true || timeoutSignal.aborted
        const exitCode = typeof e.code === 'number' ? e.code : timedOut ? 124 : 1
        resolve({ exitCode, stdout: outStr, stderr: errStr || e.message, timedOut })
      },
    )
  })
}

export async function execFileBounded(
  file: string,
  args: readonly string[],
  options: ExecFileBoundedOptions = {},
): Promise<ExecFileBoundedResult> {
  const timeoutMs = Math.max(500, Math.min(options.timeoutMs ?? DEFAULT_EXEC_TIMEOUT_MS, 300_000))
  const maxOutputBytes = Math.max(1024, Math.min(options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES, 256 * 1024))
  const runner = options.execFileFn ?? defaultExecFileFn
  const startedAt = Date.now()
  try {
    const raw = await runner(file, args, {
      cwd: options.cwd,
      env: options.env,
      timeoutMs,
      maxOutputBytes,
      signal: options.signal,
    })
    const safeOut = clampUtf8Bytes(redactOpsSecrets(raw.stdout, options.extraSecrets), maxOutputBytes)
    const safeErr = clampUtf8Bytes(redactOpsSecrets(raw.stderr, options.extraSecrets), maxOutputBytes)
    return {
      exitCode: raw.exitCode,
      stdout: safeOut.text,
      stderr: safeErr.text,
      truncated: safeOut.truncated || safeErr.truncated,
      timedOut: Boolean(raw.timedOut),
      durationMs: Date.now() - startedAt,
    }
  } catch (err) {
    const msg = redactOpsSecrets(err instanceof Error ? err.message : String(err), options.extraSecrets)
    const wrapped = new Error(msg) as NodeJS.ErrnoException
    if (err && typeof err === 'object' && 'code' in err) {
      wrapped.code = (err as NodeJS.ErrnoException).code
    }
    throw wrapped
  }
}

export interface HttpHealthProbeResult {
  url: string
  ok: boolean
  statusCode: number | null
  latencyMs: number
  error?: string
}

export async function probeHttpHealth(
  rawUrl: string,
  options: { timeoutMs?: number; expectedStatus?: number; fetchImpl?: typeof fetch } = {},
): Promise<HttpHealthProbeResult> {
  const url = assertSafeHttpHealthUrl(rawUrl)
  const timeoutMs = Math.max(500, Math.min(options.timeoutMs ?? 8_000, 30_000))
  const fetchFn = options.fetchImpl ?? fetch
  const startedAt = Date.now()
  try {
    const res = await fetchFn(url, {
      method: 'GET',
      redirect: 'manual',
      signal: AbortSignal.timeout(timeoutMs),
    })
    try {
      await res.body?.cancel()
    } catch {
      // Ignore cancel errors on already-closed streams
    }
    const ok = options.expectedStatus !== undefined
      ? res.status === options.expectedStatus
      : res.status >= 200 && res.status < 400
    return { url, ok, statusCode: res.status, latencyMs: Date.now() - startedAt }
  } catch (err) {
    return {
      url,
      ok: false,
      statusCode: null,
      latencyMs: Date.now() - startedAt,
      error: redactOpsSecrets(err instanceof Error ? err.message : String(err)),
    }
  }
}

export interface TlsCertProbeResult {
  host: string
  port: number
  ok: boolean
  authorized: boolean
  validTo: string | null
  daysRemaining: number | null
  subjectCN: string | null
  issuerCN: string | null
  error?: string
}

export type TlsProbeFn = (host: string, port: number, timeoutMs: number) => Promise<TlsCertProbeResult>

export async function probeTlsCertExpiry(
  rawHost: string,
  rawPort = 443,
  options: { timeoutMs?: number; tlsProbeFn?: TlsProbeFn } = {},
): Promise<TlsCertProbeResult> {
  const host = assertSafeHost(rawHost)
  const port = assertSafePort(rawPort)
  const timeoutMs = Math.max(500, Math.min(options.timeoutMs ?? 8_000, 30_000))
  if (options.tlsProbeFn) return options.tlsProbeFn(host, port, timeoutMs)

  return new Promise<TlsCertProbeResult>((resolve) => {
    let settled = false
    const finish = (result: TlsCertProbeResult) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      socket.destroy()
      resolve(result)
    }
    const socket = tls.connect({
      host,
      port,
      servername: isIpAddress(host) ? undefined : host,
      rejectUnauthorized: false,
    })
    const timer = setTimeout(() => {
      finish({
        host,
        port,
        ok: false,
        authorized: false,
        validTo: null,
        daysRemaining: null,
        subjectCN: null,
        issuerCN: null,
        error: `TLS probe timed out after ${timeoutMs}ms`,
      })
    }, timeoutMs)

    socket.once('secureConnect', () => {
      const cert = socket.getPeerCertificate()
      if (!cert || !cert.valid_to) {
        finish({
          host,
          port,
          ok: false,
          authorized: socket.authorized,
          validTo: null,
          daysRemaining: null,
          subjectCN: null,
          issuerCN: null,
          error: 'No peer TLS certificate returned',
        })
        return
      }
      const expiresMs = Date.parse(cert.valid_to)
      const daysRemaining = Number.isFinite(expiresMs)
        ? Math.floor((expiresMs - Date.now()) / (24 * 60 * 60 * 1000))
        : null
      finish({
        host,
        port,
        ok: daysRemaining !== null && daysRemaining > 0,
        authorized: socket.authorized,
        validTo: Number.isFinite(expiresMs) ? new Date(expiresMs).toISOString() : cert.valid_to,
        daysRemaining,
        subjectCN: typeof cert.subject?.CN === 'string' ? cert.subject.CN : null,
        issuerCN: typeof cert.issuer?.CN === 'string' ? cert.issuer.CN : null,
      })
    })

    socket.once('error', (err) => {
      finish({
        host,
        port,
        ok: false,
        authorized: false,
        validTo: null,
        daysRemaining: null,
        subjectCN: null,
        issuerCN: null,
        error: redactOpsSecrets(err.message),
      })
    })
  })
}
