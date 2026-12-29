// Zero-dependency OpenSSH `ControlMaster` persistent multiplexed transport driver (`shell: false`).
// Works immediately on Linux/WSL2/macOS/OpenSSH without installing native npm packages.
import crypto from 'node:crypto'
import { mkdir, readFile as fsReadFile, rm, writeFile as fsWriteFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {
  execFileBounded,
  type ExecFileFn,
} from '../miniprogram-ops/exec-and-probes.ts'
import {
  assertSafeHost,
  assertSafePort,
  assertSafeSshUser,
} from '../miniprogram-ops/safety-and-redaction.ts'
import { posixShellQuote, redactSshSecrets } from './host-key-and-safety.ts'
import {
  SshHostKeyError,
  SshWorkspaceError,
  type SshDirEntry,
  type SshExecOptions,
  type SshExecResult,
  type SshSession,
  type SshSftpSession,
  type SshStatEntry,
  type SshTransportDriver,
  type SshWorkspaceTarget,
} from './types.ts'

export interface OpenSshMuxDriverOptions {
  sshBinary?: string
  controlSocketDir?: string
  controlPersistSeconds?: number
  execFileFn?: ExecFileFn
}

let muxSeq = 0

function buildBaseMuxArgs(params: {
  controlPath: string
  host: string
  port: number
  username: string
  knownHostsPath?: string
  strictMode: 'strict' | 'off_test_only'
  privateKeyPath?: string
  keepaliveIntervalSec: number
  keepaliveCountMax: number
  readyTimeoutSec: number
}): string[] {
  const args: string[] = [
    '-o',
    'BatchMode=yes',
    '-o',
    `ConnectTimeout=${params.readyTimeoutSec}`,
    '-o',
    `ServerAliveInterval=${params.keepaliveIntervalSec}`,
    '-o',
    `ServerAliveCountMax=${params.keepaliveCountMax}`,
    '-o',
    `ControlPath=${params.controlPath}`,
    '-o',
    'IdentitiesOnly=yes',
    '-p',
    String(params.port),
  ]
  if (params.strictMode === 'strict') {
    args.push('-o', 'StrictHostKeyChecking=yes')
    if (params.knownHostsPath) {
      args.push('-o', `UserKnownHostsFile=${params.knownHostsPath}`)
    }
  } else {
    args.push('-o', 'StrictHostKeyChecking=no', '-o', 'UserKnownHostsFile=/dev/null')
  }
  if (params.privateKeyPath) {
    args.push('-i', params.privateKeyPath)
  }
  return args
}

function buildPythonFileBridgeSftp(
  execCommand: (cmd: string, opts?: SshExecOptions) => Promise<SshExecResult>,
): SshSftpSession {
  const runJson = async <T>(script: string, args: readonly string[]): Promise<T> => {
    const wrapped = `import errno,json,sys\ntry:\n${script
      .split('\n')
      .map((l) => ` ${l}`)
      .join('\n')}\nexcept OSError as e:\n sys.stderr.write("AR_ERRNO:" + (errno.errorcode.get(e.errno, "EIO")) + ":" + str(e) + "\\n")\n sys.exit(1)`
    const quotedArgs = args.map((a) => posixShellQuote(a)).join(' ')
    const cmd = `python3 -c ${posixShellQuote(wrapped)} ${quotedArgs}`
    const res = await execCommand(cmd, { timeoutMs: 20_000, maxOutputBytes: 4 * 1024 * 1024 })
    if (res.exitCode !== 0) {
      const errMatch = res.stderr.match(/AR_ERRNO:([A-Z0-9_]+):/)
      throw new SshWorkspaceError(
        'sftp_error',
        `Remote file op failed (exit=${res.exitCode}): ${res.stderr.trim() || res.stdout.trim()}`,
        errMatch ? { causeCode: errMatch[1] } : undefined,
      )
    }
    return JSON.parse(res.stdout) as T
  }

  return {
    async stat(remotePath: string): Promise<SshStatEntry> {
      const py =
        'import os,stat; s=os.stat(sys.argv[1]); print(json.dumps({"size":s.st_size,"mode":s.st_mode,"mtimeMs":s.st_mtime*1000,"isDirectory":stat.S_ISDIR(s.st_mode),"isFile":stat.S_ISREG(s.st_mode),"isSymbolicLink":stat.S_ISLNK(s.st_mode)}))'
      return runJson<SshStatEntry>(py, [remotePath])
    },
    async lstat(remotePath: string): Promise<SshStatEntry> {
      const py =
        'import os,stat; s=os.lstat(sys.argv[1]); print(json.dumps({"size":s.st_size,"mode":s.st_mode,"mtimeMs":s.st_mtime*1000,"isDirectory":stat.S_ISDIR(s.st_mode),"isFile":stat.S_ISREG(s.st_mode),"isSymbolicLink":stat.S_ISLNK(s.st_mode)}))'
      return runJson<SshStatEntry>(py, [remotePath])
    },
    async realpath(remotePath: string): Promise<string> {
      const py = 'import os; os.lstat(sys.argv[1]); print(json.dumps(os.path.realpath(sys.argv[1])))'
      return runJson<string>(py, [remotePath])
    },
    async readdir(remotePath: string): Promise<SshDirEntry[]> {
      const py =
        'import json,os,stat,sys; out=[]; d=sys.argv[1]\nfor e in os.scandir(d):\n s=e.stat(follow_symlinks=False)\n out.append({"filename":e.name,"size":s.st_size,"mode":s.st_mode,"mtimeMs":s.st_mtime*1000,"isDirectory":stat.S_ISDIR(s.st_mode),"isFile":stat.S_ISREG(s.st_mode),"isSymbolicLink":stat.S_ISLNK(s.st_mode)})\nprint(json.dumps(out))'
      return runJson<SshDirEntry[]>(py, [remotePath])
    },
    async readFile(remotePath: string, maxBytes: number): Promise<{ data: Buffer; truncated: boolean }> {
      const py =
        'import base64,json,sys; p=sys.argv[1]; m=int(sys.argv[2])\nwith open(p,"rb") as f: b=f.read(m+1)\nprint(json.dumps({"b64":base64.b64encode(b[:m]).decode(),"truncated":len(b)>m}))'
      const res = await runJson<{ b64: string; truncated: boolean }>(py, [
        remotePath,
        String(maxBytes),
      ])
      return { data: Buffer.from(res.b64, 'base64'), truncated: res.truncated }
    },
    async writeFile(remotePath: string, data: Buffer, mode?: number): Promise<void> {
      const CHUNK_BYTES = 48 * 1024
      const py =
        'import base64,os,sys; p=sys.argv[1]; b=base64.b64decode(sys.argv[2]); m=sys.argv[3]\nwith open(p,m) as f: f.write(b)\nif len(sys.argv)>4 and sys.argv[4]: os.chmod(p,int(sys.argv[4]))\nprint("{}")'
      if (data.length === 0) {
        await runJson<Record<string, never>>(py, [
          remotePath,
          '',
          'wb',
          mode !== undefined ? String(mode & 0o777) : '',
        ])
        return
      }
      for (let offset = 0; offset < data.length; offset += CHUNK_BYTES) {
        const chunk = data.subarray(offset, offset + CHUNK_BYTES)
        const isFirst = offset === 0
        const isLast = offset + CHUNK_BYTES >= data.length
        await runJson<Record<string, never>>(py, [
          remotePath,
          chunk.toString('base64'),
          isFirst ? 'wb' : 'ab',
          isLast && mode !== undefined ? String(mode & 0o777) : '',
        ])
      }
    },
    async rename(oldPath: string, newPath: string): Promise<void> {
      const py = 'import os,sys; os.replace(sys.argv[1],sys.argv[2]); print("{}")'
      await runJson<Record<string, never>>(py, [oldPath, newPath])
    },
    async unlink(remotePath: string): Promise<void> {
      const py = 'import os,sys; os.unlink(sys.argv[1]); print("{}")'
      await runJson<Record<string, never>>(py, [remotePath])
    },
    async mkdir(remotePath: string, mode?: number): Promise<void> {
      const py =
        'import os,sys; os.makedirs(sys.argv[1], mode=int(sys.argv[2]) if len(sys.argv)>2 and sys.argv[2] else 0o755, exist_ok=True); print("{}")'
      await runJson<Record<string, never>>(py, [
        remotePath,
        mode !== undefined ? String(mode & 0o777) : '',
      ])
    },
    async chmod(remotePath: string, mode: number): Promise<void> {
      const py = 'import os,sys; os.chmod(sys.argv[1], int(sys.argv[2])); print("{}")'
      await runJson<Record<string, never>>(py, [remotePath, String(mode & 0o777)])
    },
  }
}

export function createOpenSshMuxTransportDriver(
  options: OpenSshMuxDriverOptions = {},
): SshTransportDriver {
  const sshBin = options.sshBinary ?? 'ssh'
  const controlPersistSec = Math.max(10, Math.min(3600, options.controlPersistSeconds ?? 300))

  return {
    name: 'openssh_mux',
    async connect(target: SshWorkspaceTarget, targetKey: string): Promise<SshSession> {
      const host = assertSafeHost(target.host)
      const port = assertSafePort(target.port ?? 22)
      const username = assertSafeSshUser(target.username)
      const strictMode = target.strictHostKeyChecking ?? 'strict'

      if ((target.privateKey !== undefined || target.passphrase !== undefined) && !target.privateKeyPath) {
        throw new SshWorkspaceError(
          'invalid_target',
          'OpenSSH mux driver does not accept in-memory privateKey/passphrase without privateKeyPath (use ssh2 driver or supply privateKeyPath)',
        )
      }

      const hasInlineKnownHosts = (target.knownHostsEntries?.length ?? 0) > 0
      if (strictMode === 'strict' && !target.knownHostsPath && !hasInlineKnownHosts) {
        throw new SshHostKeyError(
          'host_key_unverified',
          `OpenSSH mux driver in strict mode requires explicit knownHostsPath or knownHostsEntries for ${host}:${port}`,
          { host, port },
        )
      }

      const socketDir =
        options.controlSocketDir ??
        path.join(os.tmpdir(), `ar-ssh-mux-${process.pid}`)
      await mkdir(socketDir, { recursive: true, mode: 0o700 })
      const hash = crypto.createHash('sha256').update(targetKey).digest('hex').slice(0, 16)
      const seq = ++muxSeq
      const controlPath = path.join(socketDir, `ctl-${hash}-${seq}.sock`)
      let ephemeralKnownHostsPath: string | null = null
      let effectiveKnownHostsPath = target.knownHostsPath
      if (hasInlineKnownHosts) {
        const mergedLines: string[] = []
        if (target.knownHostsPath) {
          try {
            const existingContent = await fsReadFile(target.knownHostsPath, 'utf8')
            mergedLines.push(existingContent.trimEnd())
          } catch (err) {
            throw new SshHostKeyError(
              'host_key_unverified',
              `Cannot read known_hosts file (${target.knownHostsPath}): ${err instanceof Error ? err.message : String(err)}`,
              { host, port },
            )
          }
        }
        mergedLines.push(...target.knownHostsEntries!)
        ephemeralKnownHostsPath = path.join(socketDir, `kh-${hash}-${seq}`)
        await fsWriteFile(ephemeralKnownHostsPath, `${mergedLines.filter(Boolean).join('\n')}\n`, {
          mode: 0o600,
        })
        effectiveKnownHostsPath = ephemeralKnownHostsPath
      }
      const baseArgs = buildBaseMuxArgs({
        controlPath,
        host,
        port,
        username,
        knownHostsPath: effectiveKnownHostsPath,
        strictMode,
        privateKeyPath: target.privateKeyPath,
        keepaliveIntervalSec: Math.max(5, Math.round((target.keepaliveIntervalMs ?? 15_000) / 1000)),
        keepaliveCountMax: target.keepaliveCountMax ?? 3,
        readyTimeoutSec: Math.max(2, Math.round((target.readyTimeoutMs ?? 15_000) / 1000)),
      })
      const destination = `${username}@${host}`

      const cleanupConnectArtifacts = async () => {
        await rm(controlPath, { force: true }).catch(() => {})
        if (ephemeralKnownHostsPath) {
          await rm(ephemeralKnownHostsPath, { force: true }).catch(() => {})
        }
      }
      let masterRes: SshExecResult
      try {
        masterRes = await execFileBounded(
          sshBin,
          [
            '-M',
            '-N',
            '-f',
            '-o',
            'ControlMaster=yes',
            '-o',
            `ControlPersist=${controlPersistSec}s`,
            ...baseArgs,
            destination,
          ],
          {
            timeoutMs: target.readyTimeoutMs ?? 15_000,
            maxOutputBytes: 16 * 1024,
            execFileFn: options.execFileFn,
          },
        )
      } catch (err) {
        await cleanupConnectArtifacts()
        throw err
      }
      if (masterRes.exitCode !== 0) {
        await cleanupConnectArtifacts()
        const cleanErr = redactSshSecrets(masterRes.stderr || masterRes.stdout)
        if (/host key verification failed|offending .* key/i.test(cleanErr)) {
          throw new SshHostKeyError(
            'host_key_mismatch',
            `OpenSSH strict host-key verification failed for ${host}:${port}: ${cleanErr}`,
            { host, port },
          )
        }
        throw new SshWorkspaceError(
          'connection_failed',
          `OpenSSH ControlMaster failed for ${destination}:${port} (exit=${masterRes.exitCode}): ${cleanErr}`,
        )
      }

      let alive = true
      const closeListeners = new Set<() => void>()
      const sessionId = `openssh_mux_${muxSeq}`

      const markClosed = () => {
        if (!alive) return
        alive = false
        for (const fn of closeListeners) {
          try {
            fn()
          } catch {
            // Isolate listener error
          }
        }
        closeListeners.clear()
      }

      const execOverMux = async (
        command: string,
        execOpts: SshExecOptions = {},
      ): Promise<SshExecResult> => {
        if (!alive) {
          throw new SshWorkspaceError('connection_closed', 'OpenSSH mux session is closed')
        }
        const res = await execFileBounded(
          sshBin,
          ['-o', 'ControlMaster=no', ...baseArgs, destination, '--', command],
          {
            timeoutMs: execOpts.timeoutMs ?? 30_000,
            maxOutputBytes: execOpts.maxOutputBytes ?? 64 * 1024,
            signal: execOpts.signal,
            extraSecrets: execOpts.extraSecrets,
            execFileFn: options.execFileFn,
          },
        )
        if (res.exitCode === 255 && /control socket|connection closed|broken pipe/i.test(res.stderr)) {
          markClosed()
          throw new SshWorkspaceError(
            'connection_closed',
            `OpenSSH mux channel dropped: ${redactSshSecrets(res.stderr, execOpts.extraSecrets)}`,
          )
        }
        return res
      }

      const sftp = buildPythonFileBridgeSftp(execOverMux)

      return {
        id: sessionId,
        targetKey,
        isAlive: () => alive,
        onClose(listener: () => void) {
          if (!alive) listener()
          else closeListeners.add(listener)
        },
        async getSftp(): Promise<SshSftpSession> {
          if (!alive) {
            throw new SshWorkspaceError('connection_closed', 'OpenSSH mux session is closed')
          }
          return sftp
        },
        exec: execOverMux,
        async close(): Promise<void> {
          if (!alive) return
          markClosed()
          try {
            await execFileBounded(
              sshBin,
              ['-O', 'exit', '-o', `ControlPath=${controlPath}`, destination],
              { timeoutMs: 5_000, maxOutputBytes: 4096, execFileFn: options.execFileFn },
            )
          } catch {
            // Best-effort master teardown
          }
          await rm(controlPath, { force: true }).catch(() => {})
          if (ephemeralKnownHostsPath) {
            await rm(ephemeralKnownHostsPath, { force: true }).catch(() => {})
          }
        },
      }
    },
  }
}
