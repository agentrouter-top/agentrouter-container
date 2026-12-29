// Promise-based wrapper over an `ssh2`-compatible SFTP subsystem with atomic POSIX rename preference.
import {
  SshWorkspaceError,
  type Ssh2SftpLike,
  type SshDirEntry,
  type SshSftpSession,
  type SshStatEntry,
} from './types.ts'

function extractSftpCauseCode(err: unknown): string | undefined {
  const e = err as (NodeJS.ErrnoException & { code?: string | number }) | undefined
  if (typeof e?.code === 'string') return e.code
  // SFTP v3 status code 2 = NO_SUCH_FILE, 3 = PERMISSION_DENIED
  if (e?.code === 2) return 'ENOENT'
  if (e?.code === 3) return 'EACCES'
  const msg = err instanceof Error ? err.message : ''
  if (/no such file|enoent/i.test(msg)) return 'ENOENT'
  if (/permission denied|eacces/i.test(msg)) return 'EACCES'
  return undefined
}

function mapStats(stats: {
  size: number
  mode: number
  mtime: number
  isDirectory(): boolean
  isFile(): boolean
  isSymbolicLink(): boolean
}): SshStatEntry {
  return {
    size: Number(stats.size ?? 0),
    mode: Number(stats.mode ?? 0),
    mtimeMs: Number(stats.mtime ?? 0) * 1000,
    isDirectory: Boolean(stats.isDirectory()),
    isFile: Boolean(stats.isFile()),
    isSymbolicLink: Boolean(stats.isSymbolicLink()),
  }
}

export function wrapSsh2Sftp(rawSftp: Ssh2SftpLike): SshSftpSession {
  return {
    stat(remotePath: string): Promise<SshStatEntry> {
      return new Promise((resolve, reject) => {
        rawSftp.stat(remotePath, (err, stats) => {
          if (err || !stats) {
            reject(
              new SshWorkspaceError(
                'sftp_error',
                `SFTP stat failed for ${remotePath}: ${err?.message ?? 'missing stats'}`,
                { causeCode: extractSftpCauseCode(err) },
              ),
            )
            return
          }
          resolve(mapStats(stats))
        })
      })
    },

    lstat(remotePath: string): Promise<SshStatEntry> {
      return new Promise((resolve, reject) => {
        const fn = typeof rawSftp.lstat === 'function' ? rawSftp.lstat.bind(rawSftp) : rawSftp.stat.bind(rawSftp)
        fn(remotePath, (err, stats) => {
          if (err || !stats) {
            reject(
              new SshWorkspaceError(
                'sftp_error',
                `SFTP lstat failed for ${remotePath}: ${err?.message ?? 'missing stats'}`,
                { causeCode: extractSftpCauseCode(err) },
              ),
            )
            return
          }
          resolve(mapStats(stats))
        })
      })
    },

    realpath(remotePath: string): Promise<string> {
      if (typeof rawSftp.realpath !== 'function') {
        return Promise.reject(
          new SshWorkspaceError('sftp_error', `SFTP realpath unsupported by driver for ${remotePath}`),
        )
      }
      return new Promise((resolve, reject) => {
        rawSftp.realpath!(remotePath, (err, absPath) => {
          if (err || !absPath) {
            reject(
              new SshWorkspaceError(
                'sftp_error',
                `SFTP realpath failed for ${remotePath}: ${err?.message ?? 'missing path'}`,
                { causeCode: extractSftpCauseCode(err) },
              ),
            )
            return
          }
          resolve(absPath)
        })
      })
    },

    readdir(remotePath: string): Promise<SshDirEntry[]> {
      return new Promise((resolve, reject) => {
        rawSftp.readdir(remotePath, (err, list) => {
          if (err || !list) {
            reject(
              new SshWorkspaceError(
                'sftp_error',
                `SFTP readdir failed for ${remotePath}: ${err?.message ?? 'empty response'}`,
              ),
            )
            return
          }
          resolve(
            list.map((item) => ({
              filename: item.filename,
              size: Number(item.attrs?.size ?? 0),
              mode: Number(item.attrs?.mode ?? 0),
              mtimeMs: Number(item.attrs?.mtime ?? 0) * 1000,
              isDirectory: Boolean(item.attrs?.isDirectory()),
              isFile: Boolean(item.attrs?.isFile()),
              isSymbolicLink: Boolean(item.attrs?.isSymbolicLink()),
            })),
          )
        })
      })
    },

    readFile(remotePath: string, maxBytes: number): Promise<{ data: Buffer; truncated: boolean }> {
      if (typeof rawSftp.createReadStream === 'function') {
        return new Promise((resolve, reject) => {
          const stream = rawSftp.createReadStream!(remotePath, { start: 0, end: maxBytes })
          const chunks: Buffer[] = []
          let total = 0
          let truncated = false
          let settled = false
          const fail = (err: Error) => {
            if (settled) return
            settled = true
            reject(
              new SshWorkspaceError(
                'sftp_error',
                `SFTP stream read failed for ${remotePath}: ${err.message}`,
                { causeCode: (err as NodeJS.ErrnoException | undefined)?.code },
              ),
            )
          }
          stream.on('data', (chunk) => {
            if (settled) return
            const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
            if (total + buf.length > maxBytes) {
              const keep = Math.max(0, maxBytes - total)
              if (keep > 0) chunks.push(buf.subarray(0, keep))
              total = maxBytes
              truncated = true
              stream.destroy?.()
              settled = true
              resolve({ data: Buffer.concat(chunks), truncated: true })
              return
            }
            chunks.push(buf)
            total += buf.length
          })
          stream.on('error', fail)
          stream.on('end', () => {
            if (settled) return
            settled = true
            resolve({ data: Buffer.concat(chunks), truncated })
          })
        })
      }
      return new Promise((resolve, reject) => {
        rawSftp.readFile(remotePath, (err, data) => {
          if (err || !data) {
            reject(
              new SshWorkspaceError(
                'sftp_error',
                `SFTP readFile failed for ${remotePath}: ${err?.message ?? 'no data'}`,
                { causeCode: (err as NodeJS.ErrnoException | undefined)?.code },
              ),
            )
            return
          }
          const buf = Buffer.isBuffer(data) ? data : Buffer.from(data)
          if (buf.length > maxBytes) {
            resolve({ data: buf.subarray(0, maxBytes), truncated: true })
          } else {
            resolve({ data: buf, truncated: false })
          }
        })
      })
    },

    writeFile(remotePath: string, data: Buffer, mode?: number): Promise<void> {
      return new Promise((resolve, reject) => {
        const cb = (err?: Error | null) => {
          if (err) {
            reject(
              new SshWorkspaceError(
                'sftp_error',
                `SFTP writeFile failed for ${remotePath}: ${err.message}`,
              ),
            )
            return
          }
          resolve()
        }
        if (mode !== undefined) {
          rawSftp.writeFile(remotePath, data, { mode }, cb)
        } else {
          rawSftp.writeFile(remotePath, data, cb)
        }
      })
    },

    rename(oldPath: string, newPath: string): Promise<void> {
      return new Promise((resolve, reject) => {
        const done = (err?: Error | null) => {
          if (err) {
            reject(
              new SshWorkspaceError(
                'sftp_error',
                `SFTP rename failed (${oldPath} -> ${newPath}): ${err.message}`,
              ),
            )
            return
          }
          resolve()
        }
        if (typeof rawSftp.ext_openssh_rename === 'function') {
          rawSftp.ext_openssh_rename(oldPath, newPath, done)
        } else {
          rawSftp.rename(oldPath, newPath, done)
        }
      })
    },

    unlink(remotePath: string): Promise<void> {
      return new Promise((resolve, reject) => {
        rawSftp.unlink(remotePath, (err) => {
          if (err) {
            reject(
              new SshWorkspaceError(
                'sftp_error',
                `SFTP unlink failed for ${remotePath}: ${err.message}`,
              ),
            )
            return
          }
          resolve()
        })
      })
    },

    mkdir(remotePath: string, mode?: number): Promise<void> {
      return new Promise((resolve, reject) => {
        const cb = (err?: Error | null) => {
          if (err) {
            reject(
              new SshWorkspaceError(
                'sftp_error',
                `SFTP mkdir failed for ${remotePath}: ${err.message}`,
              ),
            )
            return
          }
          resolve()
        }
        if (mode !== undefined) {
          rawSftp.mkdir(remotePath, { mode }, cb)
        } else {
          rawSftp.mkdir(remotePath, cb)
        }
      })
    },

    ...(typeof rawSftp.chmod === 'function'
      ? {
          chmod(remotePath: string, mode: number): Promise<void> {
            return new Promise((resolve, reject) => {
              rawSftp.chmod!(remotePath, mode, (err) => {
                if (err) {
                  reject(
                    new SshWorkspaceError(
                      'sftp_error',
                      `SFTP chmod failed for ${remotePath}: ${err.message}`,
                    ),
                  )
                  return
                }
                resolve()
              })
            })
          },
        }
      : {}),
  }
}
