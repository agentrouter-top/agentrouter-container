import { mkdtemp, rm } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  SshHostKeyError,
  SshWorkspace,
  SshWorkspacePool,
  createOpenSshMuxTransportDriver,
  type SshWorkspaceTarget,
} from '../src/ssh-workspace/index.ts'

const tempDirs: string[] = []

afterEach(async () => {
  while (tempDirs.length > 0) {
    await rm(tempDirs.pop()!, { recursive: true, force: true }).catch(() => {})
  }
})

describe('ssh-workspace zero-dep OpenSSH ControlMaster multiplexed driver', () => {
  it('enforces strict knownHostsPath, spawns shell:false ControlMaster with strict options, multiplexes exec, and tears down cleanly via -O exit', async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), 'ar-ssh-mux-test-'))
    tempDirs.push(dir)
    const calls: Array<{ file: string; args: readonly string[] }> = []

    const driver = createOpenSshMuxTransportDriver({
      controlSocketDir: dir,
      controlPersistSeconds: 120,
      execFileFn: async (file, args) => {
        calls.push({ file, args: [...args] })
        if (args.includes('-M')) {
          return { exitCode: 0, stdout: '', stderr: '' }
        }
        if (args.includes('-O')) {
          return { exitCode: 0, stdout: 'Exit request sent.\n', stderr: '' }
        }
        return { exitCode: 0, stdout: 'Linux host 6.6\n', stderr: '' }
      },
    })
    const pool = new SshWorkspacePool({ driver, reapIntervalMs: 0 })

    // Strict mode without knownHostsPath fails closed before spawning ssh!
    const badTarget: SshWorkspaceTarget = {
      host: 'srv.example.com',
      username: 'deploy',
      workspaceRoot: '/srv/app',
    }
    await expect(new SshWorkspace({ pool, target: badTarget }).exec({ command: 'uname -a' })).rejects.toBeInstanceOf(
      SshHostKeyError,
    )
    expect(calls).toHaveLength(0)

    // With explicit knownHostsPath -> ControlMaster opened once, exec reuses ControlMaster=no, close sends -O exit
    const target: SshWorkspaceTarget = {
      host: 'srv.example.com',
      port: 2222,
      username: 'deploy',
      workspaceRoot: '/srv/app',
      knownHostsPath: '/etc/ssh/known_hosts',
      privateKeyPath: '/run/secrets/deploy_ed25519',
    }
    const ws = new SshWorkspace({ pool, target })
    const r1 = await ws.exec({ command: 'uname -a' })
    const r2 = await ws.exec({ command: 'uptime' })
    expect(r1.stdout).toContain('Linux host')
    expect(r2.exitCode).toBe(0)

    // 1 ControlMaster connect + 2 multiplexed execs = 3 calls
    expect(calls).toHaveLength(3)
    expect(calls[0]!.args).toContain('ControlMaster=yes')
    expect(calls[0]!.args).toContain('StrictHostKeyChecking=yes')
    expect(calls[0]!.args).toContain('UserKnownHostsFile=/etc/ssh/known_hosts')
    expect(calls[0]!.args).toContain('BatchMode=yes')
    expect(calls[1]!.args).toContain('ControlMaster=no')
    expect(calls[2]!.args).toContain('ControlMaster=no')

    await pool.closeAll()
    expect(calls).toHaveLength(4)
    expect(calls[3]!.args).toContain('-O')
    expect(calls[3]!.args).toContain('exit')
  })
})
