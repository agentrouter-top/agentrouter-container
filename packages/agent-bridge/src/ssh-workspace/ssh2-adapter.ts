// Persistent multiplexed `ssh2`-compatible session transport adapter.
// Accepts any `Ssh2ClientLike` factory (real `ssh2` Client or mock test client) with zero mandatory npm dep.
import {
  assertSafeHost,
  assertSafePort,
  assertSafeSshUser,
} from '../miniprogram-ops/safety-and-redaction.ts'
import { redactSshSecrets, verifyPresentedHostKey } from './host-key-and-safety.ts'
import { wrapSsh2Sftp } from './ssh2-sftp-wrapper.ts'
import {
  SshHostKeyError,
  SshWorkspaceError,
  type Ssh2ClientLike,
  type Ssh2SftpLike,
  type SshExecOptions,
  type SshExecResult,
  type SshSession,
  type SshSftpSession,
  type SshTransportDriver,
  type SshWorkspaceTarget,
} from './types.ts'

const DEFAULT_READY_TIMEOUT_MS = 15_000
const DEFAULT_KEEPALIVE_INTERVAL_MS = 15_000
const DEFAULT_KEEPALIVE_COUNT_MAX = 3
const DEFAULT_EXEC_TIMEOUT_MS = 30_000
const DEFAULT_MAX_OUTPUT_BYTES = 64 * 1024

export interface Ssh2TransportOptions {
  createClient: () => Ssh2ClientLike
}

let nextSessionSeq = 0

export function createSsh2TransportDriver(options: Ssh2TransportOptions): SshTransportDriver {
  return {
    name: 'ssh2',
    async connect(target: SshWorkspaceTarget, targetKey: string): Promise<SshSession> {
      const host = assertSafeHost(target.host)
      const port = assertSafePort(target.port ?? 22)
      const username = assertSafeSshUser(target.username)
      const client = options.createClient()
      const sessionId = `ssh2_${++nextSessionSeq}`
      const extraSecrets = [
        target.passphrase ?? '',
        typeof target.privateKey === 'string'
          ? target.privateKey
          : Buffer.isBuffer(target.privateKey)
            ? target.privateKey.toString('utf8')
            : '',
      ].filter(Boolean)

      let alive = false
      let closed = false
      let hostKeyError: SshHostKeyError | null = null
      let sftpPromise: Promise<SshSftpSession> | null = null
      let rawSftpRef: Ssh2SftpLike | null = null
      const closeListeners = new Set<() => void>()

      const markClosed = () => {
        if (closed) return
        alive = false
        closed = true
        sftpPromise = null
        rawSftpRef = null
        for (const fn of closeListeners) {
          try {
            fn()
          } catch {
            // Isolate listener errors
          }
        }
        closeListeners.clear()
      }

      await new Promise<void>((resolve, reject) => {
        let settled = false
        const readyTimeoutMs = target.readyTimeoutMs ?? DEFAULT_READY_TIMEOUT_MS
        const timer = setTimeout(() => {
          if (settled) return
          settled = true
          try {
            client.destroy?.()
            client.end()
          } catch {
            // Best-effort cleanup
          }
          markClosed()
          reject(
            new SshWorkspaceError(
              'connection_failed',
              `SSH handshake timed out after ${readyTimeoutMs}ms for ${username}@${host}:${port}`,
            ),
          )
        }, readyTimeoutMs)
        timer.unref?.()

        client.on('ready', () => {
          if (settled) return
          settled = true
          clearTimeout(timer)
          alive = true
          resolve()
        })

        client.on('error', (err) => {
          markClosed()
          if (settled) return
          settled = true
          clearTimeout(timer)
          if (hostKeyError) {
            reject(hostKeyError)
            return
          }
          reject(
            new SshWorkspaceError(
              'connection_failed',
              `SSH connection error for ${username}@${host}:${port}: ${redactSshSecrets(err.message, extraSecrets)}`,
            ),
          )
        })

        client.on('close', () => {
          markClosed()
          if (settled) return
          settled = true
          clearTimeout(timer)
          if (hostKeyError) {
            reject(hostKeyError)
            return
          }
          reject(
            new SshWorkspaceError(
              'connection_closed',
              `SSH connection closed during handshake for ${username}@${host}:${port}`,
            ),
          )
        })

        client.on('end', () => {
          markClosed()
        })

        try {
          client.connect({
            host,
            port,
            username,
            ...(target.privateKey !== undefined ? { privateKey: target.privateKey } : {}),
            ...(target.passphrase !== undefined ? { passphrase: target.passphrase } : {}),
            ...(target.agentSocket ? { agent: target.agentSocket } : {}),
            readyTimeout: readyTimeoutMs,
            keepaliveInterval: target.keepaliveIntervalMs ?? DEFAULT_KEEPALIVE_INTERVAL_MS,
            keepaliveCountMax: target.keepaliveCountMax ?? DEFAULT_KEEPALIVE_COUNT_MAX,
            hostVerifier: (presentedKey) => {
              try {
                verifyPresentedHostKey(presentedKey, target)
                return true
              } catch (err) {
                hostKeyError =
                  err instanceof SshHostKeyError
                    ? err
                    : new SshHostKeyError(
                        'host_key_unverified',
                        err instanceof Error ? err.message : String(err),
                      )
                return false
              }
            },
          })
        } catch (err) {
          clearTimeout(timer)
          markClosed()
          if (!settled) {
            settled = true
            reject(
              new SshWorkspaceError(
                'connection_failed',
                `SSH connect threw for ${username}@${host}:${port}: ${redactSshSecrets(err instanceof Error ? err.message : String(err), extraSecrets)}`,
              ),
            )
          }
        }
      })

      return {
        id: sessionId,
        targetKey,
        isAlive: () => alive && !closed,
        onClose(listener: () => void) {
          if (closed) listener()
          else closeListeners.add(listener)
        },
        getSftp(): Promise<SshSftpSession> {
          if (!alive || closed) {
            return Promise.reject(
              new SshWorkspaceError('connection_closed', 'SSH session is closed'),
            )
          }
          if (!sftpPromise) {
            sftpPromise = new Promise<SshSftpSession>((resolve, reject) => {
              client.sftp((err, sftp) => {
                if (err || !sftp) {
                  sftpPromise = null
                  reject(
                    new SshWorkspaceError(
                      'sftp_error',
                      `Failed to open SFTP subsystem: ${redactSshSecrets(err?.message ?? 'no subsystem', extraSecrets)}`,
                    ),
                  )
                  return
                }
                rawSftpRef = sftp
                resolve(wrapSsh2Sftp(sftp))
              })
            })
          }
          return sftpPromise
        },
        exec(command: string, execOpts: SshExecOptions = {}): Promise<SshExecResult> {
          if (!alive || closed) {
            return Promise.reject(
              new SshWorkspaceError('connection_closed', 'SSH session is closed'),
            )
          }
          const startedAt = Date.now()
          const timeoutMs = execOpts.timeoutMs ?? DEFAULT_EXEC_TIMEOUT_MS
          const maxOutputBytes = execOpts.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES
          const mergedSecrets = [...extraSecrets, ...(execOpts.extraSecrets ?? [])]

          return new Promise<SshExecResult>((resolve, reject) => {
            client.exec(command, (err, channel) => {
              if (err || !channel) {
                reject(
                  new SshWorkspaceError(
                    'exec_error',
                    `SSH exec failed to open channel: ${redactSshSecrets(err?.message ?? 'no channel', mergedSecrets)}`,
                  ),
                )
                return
              }

              let settled = false
              let timedOut = false
              let truncated = false
              let outBytes = 0
              let errBytes = 0
              const outChunks: Buffer[] = []
              const errChunks: Buffer[] = []

              const appendBounded = (
                chunks: Buffer[],
                currentBytes: number,
                rawChunk: Buffer | string,
              ): number => {
                const buf = Buffer.isBuffer(rawChunk) ? rawChunk : Buffer.from(rawChunk, 'utf8')
                const remaining = maxOutputBytes - currentBytes
                if (remaining <= 0) {
                  truncated = true
                  return currentBytes
                }
                if (buf.length > remaining) {
                  chunks.push(buf.subarray(0, remaining))
                  truncated = true
                  return maxOutputBytes
                }
                chunks.push(buf)
                return currentBytes + buf.length
              }

              const finish = (exitCode: number) => {
                if (settled) return
                settled = true
                clearTimeout(timer)
                execOpts.signal?.removeEventListener('abort', onAbort)
                resolve({
                  exitCode,
                  stdout: redactSshSecrets(Buffer.concat(outChunks).toString('utf8'), mergedSecrets),
                  stderr: redactSshSecrets(Buffer.concat(errChunks).toString('utf8'), mergedSecrets),
                  truncated,
                  timedOut,
                  durationMs: Math.max(0, Date.now() - startedAt),
                })
              }

              const terminateChannel = () => {
                try {
                  channel.signal?.('KILL')
                } catch {
                  // Ignore signal failure
                }
                try {
                  channel.close?.()
                  channel.destroy?.()
                } catch {
                  // Ignore close failure
                }
              }

              const onAbort = () => {
                timedOut = true
                terminateChannel()
                finish(124)
              }

              const timer = setTimeout(() => {
                timedOut = true
                terminateChannel()
                finish(124)
              }, timeoutMs)
              timer.unref?.()

              if (execOpts.signal) {
                if (execOpts.signal.aborted) {
                  onAbort()
                  return
                }
                execOpts.signal.addEventListener('abort', onAbort, { once: true })
              }

              channel.on('data', (chunk) => {
                outBytes = appendBounded(outChunks, outBytes, chunk)
              })
              channel.stderr.on('data', (chunk) => {
                errBytes = appendBounded(errChunks, errBytes, chunk)
              })
              channel.on('error', (chanErr) => {
                if (settled) return
                settled = true
                clearTimeout(timer)
                execOpts.signal?.removeEventListener('abort', onAbort)
                reject(
                  new SshWorkspaceError(
                    'exec_error',
                    `SSH channel error: ${redactSshSecrets(chanErr.message, mergedSecrets)}`,
                  ),
                )
              })
              channel.on('close', (code) => {
                finish(typeof code === 'number' ? code : timedOut ? 124 : 0)
              })
            })
          })
        },
        async close(): Promise<void> {
          if (closed) return
          try {
            rawSftpRef?.end?.()
          } catch {
            // Best-effort SFTP teardown
          }
          try {
            client.end()
          } catch {
            // Best-effort client teardown
          }
          markClosed()
        },
      }
    },
  }
}
